// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The local session extension served by mesh-web (docs/local-extension.md): off unless MESH_LOCAL_EXTENSION=1;
// on, a 0600 Unix socket where a client pairs with the operator's approval through the cookie-only routes, then
// lists the incarnations it was granted. A restart keeps the credential; a logout of every device forgets it; a
// stop removes the socket. The PTY host is a double that answers `list`.
import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, type Scratch, scratchHome} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {fakePtyHost, type Front, startFront} from './web-front-lib.ts';
import {createRunnerUpload, UPLOAD_WINDOW} from '../static/runner-upload-v3.ts';
import {createUploadReceiver} from '../backend/readonly-runner/managed-v1-upload.ts';
import {ownerProjection, selectOwnerSession} from '../backend/readonly-runner/managed-v1-selection.ts';
import {readOwnerSessions} from '../backend/readonly-runner/owner-session-file.ts';
import {createScopedSessionClient} from '../backend/readonly-runner/scoped-session-client.ts';

const ALPHA = {name: 'alpha', created: 1764950400.25};
const BETA = {name: 'beta', created: 1764950460.5};

type Where = Scratch & {runtime: string; token: string; cookie: string; socket: string};

async function prepare(): Promise<Where> {
  const where = await scratchHome('lx-front-');
  const runtime = where.env.XDG_RUNTIME_DIR!;
  fs.mkdirSync(path.join(runtime, 'session-mesh'), {recursive: true, mode: 0o700});
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  // the login cookie of generation 0 (cookiegen.cookie_value)
  const cookie = `mesh_auth=${createHmac('sha256', token).update('session-mesh').digest('hex')}`;
  return {...where, runtime, token, cookie, socket: path.join(runtime, 'session-mesh', `extension-${where.port}.sock`)};
}

function host(where: Where, options: Parameters<typeof fakePtyHost>[2] = {}): Promise<net.Server> {
  return fakePtyHost(path.join(where.runtime, 'session-mesh', 'ptyhost.sock'), () => [
    {...ALPHA, pid: 10, cwd: path.join(where.home, 'documents'), activity: ALPHA.created,
      meta: {known_agent: 'claude'}, attached: 0},
    {...BETA, pid: 11, cwd: '/y', activity: BETA.created, meta: {}, attached: 0},
  ], options);
}

/** bind creates the path before chmod and listen. Probe readiness without sending a request. */
async function extensionSocket(where: Where, front: Front): Promise<void> {
  try {
    await waitFor('the extension socket', 30_000, () => new Promise<boolean>((resolve, reject) => {
      const probe = net.connect(where.socket, () => {
        probe.destroy();
        resolve(true);
      });
      probe.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(false);
        else reject(error);
      });
    }));
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${front.output()}`);
  }
}

type Reply = {status: number; body: string};

function call(where: Where, method: string, route: string, {body, headers = {}}: {body?: unknown; headers?: Record<string, string>} = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = http.request({host: '127.0.0.1', port: where.port, method, path: route, headers: {
      Host: `127.0.0.1:${where.port}`,
      ...(data ? {'Content-Type': 'application/json', 'Content-Length': String(data.length)} : {}),
      ...headers,
    }}, response => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({status: response.statusCode!, body: text}));
    });
    request.on('error', reject);
    request.end(data);
  });
}

/** A request of the page: the login cookie, same origin. */
const page = (where: Where, method: string, route: string, body?: unknown): Promise<Reply> =>
  call(where, method, route, {body, headers: {Cookie: where.cookie, Origin: `http://127.0.0.1:${where.port}`}});

/** A JSON-lines client of the extension socket. */
class Client {
  private buffer = '';
  private frames: unknown[] = [];
  private waiting: ((frame: unknown) => void) | undefined;
  closed = false;
  private socket: net.Socket;
  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', chunk => {
      this.buffer += chunk;
      for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
        const frame = JSON.parse(this.buffer.slice(0, at));
        this.buffer = this.buffer.slice(at + 1);
        if (this.waiting) { const w = this.waiting; this.waiting = undefined; w(frame); } else this.frames.push(frame);
      }
    });
    socket.on('close', () => {
      this.closed = true;
      if (this.waiting) { const w = this.waiting; this.waiting = undefined; w(null); }
    });
    socket.on('error', () => undefined);
  }
  static connect(file: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(file, () => resolve(new Client(socket)));
      socket.once('error', reject);
    });
  }
  send(frame: unknown): void { this.socket.write(JSON.stringify(frame) + '\n'); }
  next(ms = 5000): Promise<any> {
    if (this.frames.length) return Promise.resolve(this.frames.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting = undefined; reject(new Error('no frame')); }, ms);
      this.waiting = frame => { clearTimeout(timer); resolve(frame); };
    });
  }
  close(): void { this.socket.destroy(); }
}

const hello = (credential?: {client_id: string; secret: string}) =>
  ({v: 1, req: 1, op: 'hello', versions: [1], client: 'node test', ...(credential ? {credential} : {})});

test('off unless MESH_LOCAL_EXTENSION=1: no socket, and the routes say so', {timeout: 60_000}, async () => {
  const where = await prepare();
  const pty = await host(where);
  const front = await startFront({...where.env, MESH_LOCAL_EXTENSION: undefined}, where.port);
  try {
    assert.equal(fs.existsSync(where.socket), false, 'no socket without the variable');
    const state = await page(where, 'GET', '/api/local-clients');
    assert.equal(state.status, 200);
    assert.deepEqual(JSON.parse(state.body), {enabled: false});
    const pairing = await page(where, 'POST', '/api/local-clients/pairing', {code: 'AAAAAAAA', approve: true});
    assert.equal(pairing.status, 404);
  } finally {
    await front.stop();
    pty.close();
    removeScratch(where.scratch);
  }
});

test('pair through the page, list granted incarnations, survive a restart, forget on logout-all', {timeout: 120_000}, async () => {
  const where = await prepare();
  const env = {...where.env, MESH_LOCAL_EXTENSION: '1'};
  const pty = await host(where);
  let front: Front | undefined;
  try {
    front = await startFront(env, where.port);
    await extensionSocket(where, front);
    const st = fs.lstatSync(where.socket);
    assert.ok(st.isSocket());
    assert.equal(st.mode & 0o777, 0o600, 'the socket is 0600');
    assert.equal(st.uid, process.getuid!());

    // the routes are the cookie's only: the master token is refused
    const bearer = await call(where, 'GET', '/api/local-clients', {headers: {Authorization: `Bearer ${where.token}`}});
    assert.equal(bearer.status, 401);

    const client = await Client.connect(where.socket);
    client.send(hello());
    assert.deepEqual(await client.next(), {v: 1, req: 1, ok: true, version: 1, paired: false});
    client.send({v: 1, req: 2, op: 'pair.request', label: 'node viewer'});
    const pending = await client.next();
    assert.equal(pending.event, 'pair.pending');
    assert.equal(pending.expires_in, 120);
    const state = JSON.parse((await page(where, 'GET', '/api/local-clients')).body);
    assert.equal(state.enabled, true);
    assert.equal(state.pending.length, 1);
    assert.equal(state.pending[0].code, pending.code);
    assert.equal(state.pending[0].label, 'node viewer');

    // a cross-origin approval is refused, the page's is accepted
    const foreign = await call(where, 'POST', '/api/local-clients/pairing', {body: {code: pending.code, approve: true},
      headers: {Cookie: where.cookie, Origin: 'http://evil.example'}});
    assert.equal(foreign.status, 403);
    const crossSite = await call(where, 'POST', '/api/local-clients/pairing', {body: {code: pending.code, approve: true},
      headers: {Cookie: where.cookie, Origin: `http://127.0.0.1:${where.port}`, 'Sec-Fetch-Site': 'cross-site'}});
    assert.equal(crossSite.status, 403);
    assert.equal((await page(where, 'POST', '/api/local-clients/pairing', {code: pending.code, approve: true})).status, 200);
    const paired = await client.next();
    assert.equal(paired.ok, true);
    const credential = paired.credential as {client_id: string; secret: string};
    assert.match(credential.secret, /^[A-Za-z0-9_-]{43}$/);

    const store = path.join(where.confDir, 'local-clients.json');
    assert.equal(fs.statSync(store).mode & 0o777, 0o600, 'the store is 0600');
    assert.equal(fs.readFileSync(store, 'utf8').includes(credential.secret), false, 'the secret is not stored');
    assert.equal((await page(where, 'GET', '/api/local-clients')).body.includes(credential.secret), false);

    // nothing granted yet; then alpha, list only
    const viewer = await Client.connect(where.socket);
    viewer.send(hello(credential));
    assert.equal((await viewer.next()).paired, true);
    viewer.send({v: 1, req: 2, op: 'sessions.list'});
    assert.deepEqual((await viewer.next()).sessions, []);
    const granted = await page(where, 'POST', '/api/local-clients/grant',
      {client_id: credential.client_id, session: ALPHA, rights: ['list']});
    assert.equal(granted.status, 200, granted.body);
    viewer.send({v: 1, req: 3, op: 'sessions.list'});
    assert.deepEqual((await viewer.next()).sessions, [{...ALPHA, agent: 'claude', rights: ['list']}]);
    viewer.send({v: 1, req: 4, op: 'input', session: ALPHA, data: 'bHMK'});
    assert.equal((await viewer.next()).error.code, 'unknown_op');
    viewer.close();
    client.close();

    // a restart keeps the client and its grant
    await front.stop();
    assert.equal(fs.existsSync(where.socket), false, 'the socket is removed on stop');
    front = await startFront(env, where.port);
    await extensionSocket(where, front);
    const again = await Client.connect(where.socket);
    again.send(hello(credential));
    assert.equal((await again.next()).paired, true);
    again.send({v: 1, req: 2, op: 'sessions.list'});
    assert.deepEqual((await again.next()).sessions, [{...ALPHA, agent: 'claude', rights: ['list']}]);

    // a logout of every device forgets the local clients and closes their connections
    const out = await call(where, 'POST', '/api/logout-all', {headers: {Authorization: `Bearer ${where.token}`}});
    assert.equal(out.status, 200, out.body);
    assert.equal(await again.next(), null, 'the paired connection is closed');
    const late = await Client.connect(where.socket);
    late.send(hello(credential));
    assert.equal((await late.next()).error.code, 'unauthenticated');
    late.close();
  } finally {
    await front?.stop();
    pty.close();
    removeScratch(where.scratch);
  }
});

test('dedicated runner reads only a fresh authoritative incarnation row', {timeout: 120_000}, async () => {
  const where = await prepare();
  const env = {...where.env, MESH_LOCAL_EXTENSION: '1'};
  const pty = await host(where);
  let front: Front | undefined;
  try {
    front = await startFront(env, where.port);
    await extensionSocket(where, front);
    const pair = await Client.connect(where.socket);
    pair.send(hello());
    assert.equal((await pair.next()).paired, false);
    pair.send({v: 1, req: 2, op: 'pair.request', label: 'managed runner'});
    const pending = await pair.next();
    assert.equal(pending.event, 'pair.pending');
    assert.equal((await page(where, 'POST', '/api/local-clients/pairing',
      {code: pending.code, approve: true})).status, 200);
    const credential = (await pair.next()).credential as {client_id: string; secret: string};
    pair.close();
    assert.equal((await page(where, 'POST', '/api/local-clients/grant',
      {client_id: credential.client_id, session: ALPHA, rights: ['list']})).status, 200);
    await front.stop();
    front = await startFront({...env, MESH_RUNNER_LOCAL_CLIENT_ID: credential.client_id}, where.port);
    await extensionSocket(where, front);
    const reader = createScopedSessionClient(where.socket,
      {clientId: credential.client_id, secret: credential.secret});
    const result = await reader.project(ALPHA);
    assert.equal(result.kind, 'row');
    if (result.kind === 'row') {
      assert.equal(result.row.name, ALPHA.name);
      assert.equal(result.row.created, ALPHA.created);
      assert.equal(result.row.kind, 'mesh');
      assert.equal(Object.hasOwn(result.row, 'pty_capabilities'), false);
    }
    const target = path.join(where.home, 'example with spaces.diff');
    const contents = Buffer.from('@@ -1 +1 @@\n-old\n+new\n'.repeat(2400));
    fs.writeFileSync(target, contents);
    const description = await page(where, 'POST', '/api/view', {target});
    assert.equal(description.status, 200);
    const url = JSON.parse(description.body).url;
    const authorize = async () => 'A'.repeat(43);
    const lifetime = new AbortController();
    const approval = await authorize();
    await assert.rejects(reader.beginUpload(ALPHA, approval, 'sample.bin', 3, lifetime.signal));
    assert.equal((await reader.readDocument(ALPHA, url, authorize)).kind, 'out_of_scope');
    assert.equal(await reader.describeDocument(ALPHA, target, [], authorize), null);
    await front.stop();
    front = await startFront({...env, MESH_RUNNER_LOCAL_CLIENT_ID: credential.client_id,
      MESH_RUNNER_DOCUMENT_CLIENT_ID: credential.client_id, MESH_RUNNER_DOCUMENT_APPROVAL: approval}, where.port);
    await extensionSocket(where, front);
    await assert.rejects(reader.beginUpload(ALPHA, approval, 'sample.bin', 3, lifetime.signal));
    await front.stop();
    front = await startFront({...env, MESH_RUNNER_LOCAL_CLIENT_ID: credential.client_id,
      MESH_RUNNER_DOCUMENT_CLIENT_ID: credential.client_id, MESH_RUNNER_DOCUMENT_APPROVAL: approval,
      MESH_RUNNER_UPLOAD_APPROVAL: approval}, where.port);
    await extensionSocket(where, front);
    await assert.rejects(reader.beginUpload(BETA, approval, 'sample.bin', 3, lifetime.signal));
    await assert.rejects(reader.beginUpload(ALPHA, 'B'.repeat(42) + 'A', 'sample.bin', 3, lifetime.signal));
    const aborted = await reader.beginUpload(ALPHA, approval, 'sample.bin', 3, lifetime.signal);
    await aborted.append(Buffer.from('a'));
    aborted.abort();
    const sender = createRunnerUpload({send(text) {
      queueMicrotask(() => assert.ok(receiver.receive(JSON.parse(text))));
    }}, ALPHA, lifetime.signal);
    const receiver = createUploadReceiver({send(text) {
      queueMicrotask(() => assert.ok(sender.receive(JSON.parse(text))));
    }}, ALPHA, {
      async current() { return !lifetime.signal.aborted; },
      begin: (name, size, signal) => reader.beginUpload(ALPHA, approval, name, size, signal),
    });
    try {
      const bytes = randomBytes(UPLOAD_WINDOW * 2 + 19);
      const response = await sender.request('/api/upload?name=sample.bin', {method: 'POST', body: new Blob([bytes])});
      assert.equal(response.status, 200);
      const stored = (await response.json()).path;
      assert.equal(path.basename(stored), 'sample.bin');
      assert.deepEqual(fs.readFileSync(stored), bytes);
      assert.equal(fs.statSync(stored).mode & 0o777, 0o600);
      await waitFor('cancelled upload removed', 3000, () => fs.readdirSync(path.dirname(stored)).length === 1);
    } finally { lifetime.abort(); receiver.close(); }
    await extensionSocket(where, front);
    assert.deepEqual(await reader.readDocument(ALPHA, url, async () => 'B'.repeat(42) + 'A'), {kind: 'out_of_scope'});
    const read = await reader.readDocument(ALPHA, url, authorize);
    assert.equal(read.kind, 'file');
    if (read.kind === 'file') assert.ok(read.bytes.equals(contents));
    const docs = path.join(where.home, 'documents');
    fs.mkdirSync(docs);
    const files = [['README.md', '# Title\n'], ['index.html', '<h1>Title</h1>']] as const;
    for (const [name, body] of files) {
      const target = path.join(docs, name);
      fs.writeFileSync(target, body);
      const directory = JSON.parse((await page(where, 'POST', '/api/view', {target})).body);
      assert.match(directory.url, /^\/view\/v2\.d\./);
      const descriptor = await reader.describeDocument(ALPHA, name, [docs], authorize);
      assert.ok(descriptor);
      fs.writeFileSync(path.join(where.home, name), 'different file in the home directory');
      const relative = await reader.describeDocument(ALPHA, name, [], authorize);
      assert.ok(relative);
      assert.deepEqual(await reader.readDocument(ALPHA, relative.url, authorize),
        {kind: 'file', bytes: Buffer.from(body)});
      assert.match(descriptor.url, /^\/view\/v2\.f\./);
      assert.equal(descriptor.ext, path.extname(name));
      assert.deepEqual(await reader.readDocument(ALPHA, descriptor.url, authorize),
        {kind: 'file', bytes: Buffer.from(body)});
      assert.equal(await reader.describeDocument(BETA, target, [], authorize), null);
      assert.equal(await reader.describeDocument(ALPHA, target, [], async () => 'B'.repeat(42) + 'A'), null);
      assert.deepEqual(await reader.readDocument(ALPHA, directory.url, authorize), {kind: 'out_of_scope'});
    }
    // The local view policy narrows session-opened documents to one file.
    fs.writeFileSync(path.join(where.confDir, 'session-opened-documents.json'), JSON.stringify({
      version: 1, all_until: 0,
      paths: Object.fromEntries(files.map(([name]) => [path.join(docs, name), Date.now() / 1000 + 300])),
    }));
    for (const [name, body] of files) {
      const target = path.join(docs, name);
      const scoped = JSON.parse((await page(where, 'POST', '/api/view', {target})).body);
      assert.match(scoped.url, /^\/view\/v2\.f\./);
      assert.deepEqual(await reader.readDocument(ALPHA, scoped.url, authorize),
        {kind: 'file', bytes: Buffer.from(body)});
    }
    assert.equal((await reader.readDocument(BETA, url, authorize)).kind, 'out_of_scope');
    fs.truncateSync(target, 0);
    assert.deepEqual(await reader.readDocument(ALPHA, url, authorize), {kind: 'file', bytes: Buffer.alloc(0)});

    // Keep both the native front and its client alive across all four menus.
    // Publication and the dedicated client's List grant change independently.
    const grantFile = path.join(fs.realpathSync(where.home), 'owner.json');
    const publish = (sessions: typeof ALPHA[]) => {
      fs.writeFileSync(grantFile + '.new', JSON.stringify({approval, sessions}), {mode: 0o600});
      fs.renameSync(grantFile + '.new', grantFile);
    };
    const choose = async (target: typeof ALPHA, expected: typeof ALPHA[]) => {
      const current = [ALPHA, BETA];
      let menu;
      const channel = {
        readyState: 'open', addEventListener() {}, removeEventListener() {},
        send(body: string) { menu = JSON.parse(body).sessions; },
        close() { this.readyState = 'closed'; },
      };
      const ready = {handoff(next: (event: {data: unknown}) => void) {
        next({data: JSON.stringify({v: 2, t: 'select', ...target})});
      }};
      const picked = await selectOwnerSession(channel, ready, current, {
        listed: ownerProjection({socketPath: where.socket, clientId: credential.client_id, secret: credential.secret}),
        allowed: () => readOwnerSessions(grantFile, approval),
        live: async () => current,
      });
      assert.deepEqual(menu, expected);
      assert.deepEqual(picked, target);
    };
    const setBeta = async (rights: string[]) => {
      const result = await page(where, 'POST', '/api/local-clients/grant',
        {client_id: credential.client_id, session: BETA, rights});
      assert.equal(result.status, 200);
    };
    publish([ALPHA, BETA]);
    await choose(ALPHA, [ALPHA]);
    await setBeta(['list']);
    await choose(BETA, [ALPHA, BETA]);
    publish([BETA]);
    await choose(BETA, [BETA]);
    publish([ALPHA, BETA]);
    await setBeta([]);
    await choose(ALPHA, [ALPHA]);

    fs.truncateSync(target, 4194305);
    assert.equal((await reader.readDocument(ALPHA, url, authorize)).kind, 'too_large');
    assert.deepEqual(await reader.project(BETA), {kind: 'out_of_scope'});
    assert.equal((await page(where, 'POST', '/api/local-clients/grant',
      {client_id: credential.client_id, session: ALPHA, rights: []})).status, 200);
    assert.deepEqual(await reader.project(ALPHA), {kind: 'out_of_scope'});
    assert.equal((await reader.readDocument(ALPHA, url, authorize)).kind, 'out_of_scope');
  } finally {
    await front?.stop();
    pty.close();
    removeScratch(where.scratch);
  }
});

test('resize follows the matching claim reply even when size notifications disagree', {timeout: 60_000}, async () => {
  const where = await prepare();
  const frames: string[] = [];
  const actor = {created: ALPHA.created, slot: 2, generation: 7};
  const pty = await host(where, {writer(kind, payload) {
    if (kind === 'C') {
      assert.deepEqual(JSON.parse(payload.toString()).input_ack_v2, {mode: 'new', created: ALPHA.created, draft: false});
      return [['C', {ok: true, input_ack_v2: actor, pty_capabilities: ['acknowledged_input_v2']}]];
    }
    frames.push(kind);
    if (kind === 'I') return [['C', {input_ack: false, seq: 0, reason: 'invalid_frame'}]];
    if (kind !== 'R') return [];
    const {resize_ack_v1: seq, rows} = JSON.parse(payload.toString());
    const accepted = rows === 30;
    const ack = {...actor, resize_ack_v1: true, seq, accepted};
    // A fenced claim receives a refusal without a new size announcement.
    if (rows === 31) return [['C', ack]];
    return [
      ['S', {owner: accepted ? 'other' : 'you', rows, cols: 80}],
      ['C', {...ack, accepted: !accepted, generation: 6}],
      ['C', {...ack, accepted: !accepted, seq: seq + 1}],
      ['C', ack],
    ];
  }});
  let front: Front | undefined;
  try {
    front = await startFront({...where.env, MESH_LOCAL_EXTENSION: '1'}, where.port);
    await extensionSocket(where, front);
    const pair = await Client.connect(where.socket);
    pair.send(hello());
    await pair.next();
    pair.send({v: 1, req: 2, op: 'pair.request', label: 'resize test'});
    const pending = await pair.next();
    assert.equal((await page(where, 'POST', '/api/local-clients/pairing',
      {code: pending.code, approve: true})).status, 200);
    const {credential} = await pair.next();
    pair.close();
    assert.equal((await page(where, 'POST', '/api/local-clients/grant',
      {client_id: credential.client_id, session: ALPHA, rights: ['list', 'resize']})).status, 200);
    const writer = await Client.connect(where.socket);
    writer.send({...hello(credential), features: ['terminal.resize']});
    assert.equal((await writer.next()).paired, true);
    for (const [req, rows] of [[2, 30], [3, 31]]) {
      writer.send({v: 1, req, op: 'terminal.resize', session: ALPHA, rows, cols: 80});
      const answer = await writer.next();
      if (rows === 30) assert.equal(answer.ok, true);
      else {
        assert.equal(answer.error.code, 'busy');
        assert.match(answer.error.message, /cannot be claimed now/);
      }
    }
    assert.deepEqual(frames, ['R', 'R']);
    writer.close();
  } finally {
    await front?.stop();
    pty.close();
    removeScratch(where.scratch);
  }
});
