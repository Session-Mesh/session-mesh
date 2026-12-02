// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The G4 and G7a routes answered by mesh-web itself (ocaml/web/g4_routes.ml, g7a_routes.ml) against
// server.py. Both servers share ONE configuration directory and ONE scripted PTY host: the mailbox
// (agent-mail.json) is the same file, put back to the same bytes before each request, so the two
// answers must be equal byte for byte. mesh-web runs with no server.py behind it (its backend socket
// is its own port's): a forwarded request is a 502. Then server.py writes mail the front reads.
// That front is MESH_FRONT_FORWARD_WEB (mesh-web without the session-request store's owner), which can share the
// directory; the second test runs the same vectors on the deployed pair, each on its own directory.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {freePort, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, startFront, type Front, type Parsed, MESH_FORWARD_WEB} from './web-front-lib.ts';
import {assertBackendBehind, startRealPair, type Pair} from './web-front-real-pair-lib.ts';

type Body = {text?: string; size?: number; repeat?: string};
type Vector = {name: string; method: string; path: string; auth: string; contentType?: string; origin?: string;
  site?: string; accept?: string; body?: Body; host?: string; flow?: string};

const VECTORS: Vector[] = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'web-front-g4-g7a-vectors.json'), 'utf8')).vectors;
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';

const N1 = '1a'.repeat(16);
const N2 = '2b'.repeat(16);
const N3 = '3c'.repeat(16);
const item = (name: string, created: number, meta: Record<string, unknown>): Record<string, unknown> =>
  ({name, pid: 4242, cwd: '/tmp', created, activity: created + 1, attached: 0, meta});
const LISTING = [
  item('agent1', 1_700_000_000.5, {nonce: N1, agent: 'claude'}),
  item('agent2', 1_700_000_001, {nonce: N2, agent: 'shell', known_agent: 'codex'}),
  item('shell1', 1_700_000_002.25, {nonce: N3, agent: 'shell'}),
  item('oc1', 1_700_000_003, {nonce: '4d'.repeat(16), agent: 'opencode', notice: 'opencode-unsupported'}),
  item('pi1', 1_700_000_004, {nonce: '5e'.repeat(16), agent: 'pi', known_agent: ''}),
];
const CREATED: Record<string, number> = {agent1: 1_700_000_000.5, agent2: 1_700_000_001};

function bodyOf(spec: Body | undefined): Buffer {
  if (!spec) return Buffer.alloc(0);
  if (spec.repeat !== undefined) return Buffer.alloc(spec.size!, spec.repeat);
  const text = Buffer.from(spec.text ?? '', 'utf8');
  if (spec.size === undefined) return text;
  const pad = Buffer.alloc(spec.size - text.length, ' ');
  return Buffer.concat([text.subarray(0, text.length - 1), pad, text.subarray(text.length - 1)]);
}

function sessionToken(master: string, name: string, nonce: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${nonce}`).digest('hex');
  return `ms1.${name}.${nonce}.${mac}`;
}

function credentials(auth: string, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'cookie-and-empty-authorization': return `Cookie: mesh_auth=${cookie}\r\nAuthorization:\r\n`;
    case 'cookie-and-bearer': return `Cookie: mesh_auth=${cookie}\r\nAuthorization: Bearer ${token}\r\n`;
    case 'none': return '';
    case 'wrong-bearer': return 'Authorization: Bearer nope\r\n';
    case 'forged-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    case 'agent1': return `Authorization: MeshSession ${sessionToken(token, 'agent1', N1)}\r\n`;
    case 'agent2': return `Authorization: MeshSession ${sessionToken(token, 'agent2', N2)}\r\n`;
    case 'shell1': return `Authorization: MeshSession ${sessionToken(token, 'shell1', N3)}\r\n`;
    case 'dead-session': return `Authorization: MeshSession ${sessionToken(token, 'gone1', N3)}\r\n`;
    case 'forged-session': return `Authorization: MeshSession ms1.agent1.${N1}.${'0'.repeat(64)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function requestOf(v: Vector, token: string): Buffer {
  const body = bodyOf(v.body);
  const head = `${v.method} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth, token)}` +
    (v.origin ? `Origin: ${v.origin}\r\n` : '') + (v.site ? `Sec-Fetch-Site: ${v.site}\r\n` : '') +
    (v.accept ? `Accept: ${v.accept}\r\n` : '') + (v.contentType ? `Content-Type: ${v.contentType}\r\n` : '') +
    (v.body ? `Content-Length: ${body.length}\r\n` : '') + 'Connection: close\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

const frame = (kind: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

type Host = {server: net.Server; mode: {value: string}};

/** The PTY host both servers use, one request per connection; `mode` scripts its list and its notes. */
async function scriptedHost(socketPath: string): Promise<Host> {
  const mode = {value: 'normal'};
  const answer = (socket: net.Socket, raw: Buffer): void => {
    let request: Record<string, unknown> = {};
    try { request = JSON.parse(raw.toString('utf8')); } catch { /* an unknown op */ }
    const json = (value: unknown): void => { socket.end(frame('C', Buffer.from(JSON.stringify(value)))); };
    const text = (value: string): void => { socket.end(frame('C', Buffer.from(value))); };
    if (request.op === 'list') {
      switch (mode.value) {
        // the session tokens stay valid: only the shape server.host and _agent_mail_live check differs
        case 'list-invalid': return json([...LISTING, {name: 'x', created: 1, meta: {}}]);
        case 'list-refused': return json({error: 'list refused'});
        case 'list-refused-not-text': return json({error: 3});
        case 'list-down': socket.destroy(); return;
        case 'list-unintegrated': return json([...LISTING, item('other', 1_700_000_005, {known_agent: 'unlisted'})]);
        case 'list-unhashable': return json([...LISTING, item('weird', 5, {agent: ['claude']})]);
        case 'list-duplicate': return json([...LISTING, item('agent2', 1_700_000_009, {agent: 'codex'})]);
        case 'list-int-created': return json(LISTING.map(i => ({...i, created: Math.floor(i.created as number)})));
        default: return json(LISTING);
      }
    }
    if (request.op === 'update_notes') {
      switch (mode.value) {
        case 'notes': return json({ok: true, notes: {body: 'What is new: é   <b>', tag: 'v0.2.0', n: 1.5, z: -0.0}});
        case 'notes-raw': return text('{"ok":true,"notes":{"body":"one","body":"two","big":123456789012345678901234567890,"f":1e400}}');
        case 'notes-error-and-notes': return json({error: 'x', notes: {body: 'still'}});
        case 'notes-body-not-text': return json({ok: true, notes: {body: 5}});
        case 'notes-not-object': return json({ok: true, notes: ['body']});
        case 'notes-list': return json([1, 2]);
        case 'notes-close': socket.destroy(); return;
        case 'notes-not-json': return text('{"notes":');
        default: return json({ok: true});
      }
    }
    if (request.op === 'notify_if') return json({ok: false, reason: 'unsupported'});
    return json({error: 'unknown op'});
  };
  const server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      if (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1))
        answer(socket, pending.subarray(5, 5 + pending.readUInt32BE(1)));
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  await new Promise<void>(resolve => server.listen(socketPath, () => resolve()));
  return {server, mode};
}

/** mesh-history (--flow-read prints by <conf>/flow-mode; --flow-write accepts) and mesh-platform update-image (by url). */
function programs(dir: string): {history: string; platform: string} {
  const history = path.join(dir, 'mesh-history');
  fs.writeFileSync(history, `#!/bin/sh
cat >/dev/null
[ "$1" = --flow-read ] || exit 0
mode=$(cat "$MESH_CONF_DIR/flow-mode" 2>/dev/null)
names=$(env | cut -d= -f1 | LC_ALL=C sort | tr '\\n' ,)
case "$mode" in
  fail) printf '{"error":"x"}\\n'; exit 3;;
  noline) printf '{"events":[]}'; exit 0;;
  empty) exit 0;;
  two) printf '{"a":1}\\n{"b":2}\\n'; exit 0;;
  signal) kill -9 $$;;
esac
printf '{"events":[{"kind":"message","time":1.5}],"names":"%s","path":"%s","lang":"%s"}\\n' "$names" "$PATH" "$LANG"
`, {mode: 0o700});
  const platform = path.join(dir, 'mesh-platform');
  fs.writeFileSync(platform, `#!/bin/sh
input=$(cat)
case "$input" in
  *u-png*) printf '{"status":200,"type":"image/png"}\\n'; printf '%s' "$input";;
  *u-notype*) printf '{"status":200}\\nraw';;
  *u-charset*) printf '{"status":200,"type":"image/png; charset=x"}\\nraw';;
  *u-404*) printf '{"status":404}\\n';;
  *u-429*) printf '{"status":429,"type":"x"}\\n';;
  *u-500*) printf '{"status":500}\\n';;
  *u-200s*) printf '{"status":"200"}\\nraw';;
  *u-list*) printf '[200]\\nraw';;
  *u-nostatus*) printf '{"type":"image/png"}\\nraw';;
  *u-garbage*) printf 'not json\\nraw';;
  *u-exit*) printf '{"status":200,"type":"image/gif"}\\nGIF'; exit 4;;
  *) printf '{"status":400}\\n';;
esac
`, {mode: 0o700});
  return {history, platform};
}

const keepAlive = (request: Buffer): Buffer => Buffer.from(request.toString('latin1').replace('Connection: close\r\n', ''), 'latin1');

function normalise(response: Parsed, where: Scratch): {status: number; headers: [string, string][]; body: string} {
  const body = response.body.toString('latin1').replaceAll(where.scratch, '<scratch>');
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body};
}

async function call(port: number, method: string, target: string, header: string, body?: unknown): Promise<Parsed> {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const request = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${header}` +
    (body === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\n`) +
    'Connection: close\r\n\r\n';
  return parseResponse((await exchange(port, Buffer.concat([Buffer.from(request, 'latin1'), payload]), {quiet: 5000})).data);
}

test('mesh-web answers the G4 and G7a routes as server.py does, on the same files', {timeout: 600_000}, async () => {
  const where = await scratchHome('front-g4-g7a-');
  let python: ChildProcess | undefined;
  let mesh: Front | undefined;
  let host: Host | undefined;
  try {
    const tools = programs(where.scratch);
    Object.assign(where.env, {MESH_MESH_HISTORY_CMD: tools.history, MESH_MESH_PLATFORM_CMD: tools.platform});
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    const started = await runServer(where);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const generation = path.join(where.confDir, 'cookie-generation');
    if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
    const frontPort = await freePort();
    mesh = await startFront({...where.env, MESH_PORT: String(frontPort)}, frontPort, '127.0.0.1', [], undefined, MESH_FORWARD_WEB);
    const bearer = `Authorization: Bearer ${token}\r\n`;
    const cookie = `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`;
    const agent = (name: 'agent1' | 'agent2'): string => credentials(name, token);

    const control = await call(frontPort, 'GET', '/api/sessions', bearer);
    assert.equal(control.status, 502, 'the front has no backend');

    host.mode.value = 'list-unintegrated';
    const peersPath = '/api/agent-mail/@self/peers';
    const expectedPeers = {peers: [{id: 'agent2', created: CREATED.agent2, agent: 'codex'},
      {id: 'pi1', created: 1_700_000_004, agent: 'pi'}]};
    for (const port of [where.port, frontPort]) {
      const peers = await call(port, 'GET', peersPath, agent('agent1'));
      assert.equal(peers.status, 200);
      assert.deepEqual(JSON.parse(peers.body.toString()), expectedPeers, 'Pi is listed and unintegrated sessions are excluded');
    }
    host.mode.value = 'normal';

    // The state every vector starts from, written by server.py: one message from agent1 to
    // agent2, the consent request agent2's read created, and one standing policy agent1 <-> agent2.
    let r = await call(where.port, 'POST', '/api/agent-mail/@self/send', agent('agent1'),
      {target: 'agent2', target_created: CREATED.agent2, kind: 'message', text: 'Hello <agent2> é'});
    assert.equal(r.status, 200, r.body.toString());
    const first = JSON.parse(r.body.toString()).receipt.id as string;
    r = await call(where.port, 'POST', '/api/agent-mail/@self/read', agent('agent2'), {message_id: first});
    assert.equal(r.status, 202, r.body.toString());
    r = await call(where.port, 'POST', '/api/agent-mail/@self/send', agent('agent2'),
      {target: 'agent1', target_created: CREATED.agent1, kind: 'task', text: 'Hi'});
    assert.equal(r.status, 200, r.body.toString());
    const second = JSON.parse(r.body.toString()).receipt.id as string;
    r = await call(where.port, 'POST', '/api/agent-mail/@self/read', agent('agent1'), {message_id: second});
    assert.equal(r.status, 202, r.body.toString());
    const pending = JSON.parse(r.body.toString()).pending.id as string;
    r = await call(where.port, 'POST', `/api/agent-mail/consent/${pending}/decision`, cookie, {decision: 'always'});
    assert.equal(r.status, 200, r.body.toString());
    // the wake dispatcher claims the wake of agent1's message: wait until the mailbox no longer changes
    const mailbox = path.join(where.confDir, 'agent-mail.json');
    for (let previous = ''; ;) {
      await new Promise(resolve => setTimeout(resolve, 400));
      const now = fs.readFileSync(mailbox, 'utf8');
      if (now === previous) break;
      previous = now;
    }

    const files = ['agent-mail.json'].map(name => path.join(where.confDir, name));
    const fixture = files.map(file => fs.readFileSync(file));
    const restore = (): void => {
      // replaced at once: server.py's wake dispatcher may read the mailbox meanwhile
      files.forEach((file, i) => { fs.writeFileSync(`${file}.fixture`, fixture[i]!, {mode: 0o600}); fs.renameSync(`${file}.fixture`, file); });
      for (const name of fs.readdirSync(where.confDir))
        if (name.includes('.corrupt-')) fs.rmSync(path.join(where.confDir, name));
    };

    const failures: string[] = [];
    for (const v of VECTORS) {
      const request = requestOf(v, token);
      const observe = async (port: number): Promise<unknown> => {
        restore();
        host!.mode.value = v.host ?? 'normal';
        fs.writeFileSync(path.join(where.confDir, 'flow-mode'), v.flow ?? 'ok');
        const {data} = await exchange(port, request, {quiet: 3000});
        let parsed: unknown;
        try { parsed = normalise(parseResponse(data, v.method === 'HEAD'), where); }
        catch (error) { parsed = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
        return {response: parsed, files: files.map(file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)};
      };
      const expected = await observe(where.port);
      const actual = await observe(frontPort);
      try { assert.deepEqual(actual, expected); }
      catch {
        const [a, b] = [actual, expected] as {response: unknown; files: unknown}[];
        failures.push(`${v.name}: ${JSON.stringify(a!.files) === JSON.stringify(b!.files) ? '' : '(the files differ) '}\n` +
          `  python ${JSON.stringify(b!.response).slice(0, 700)}\n  front  ${JSON.stringify(a!.response).slice(0, 700)}`);
      }
    }
    host.mode.value = 'normal';
    assert.deepEqual(failures, [], failures.join('\n'));

    // Several requests on one connection, the same on both servers.
    restore();
    const byName = (name: string): Buffer => requestOf(VECTORS.find(v => v.name === name)!, token);
    const batch = Buffer.concat([keepAlive(byName('peers: agent1')), keepAlive(byName('notes: announced')),
      keepAlive(byName('messages: agent2')), keepAlive(byName('flow: events')), byName('consent: projection')]);
    const many = async (port: number): Promise<unknown> => {
      restore();
      const data = (await exchange(port, batch, {quiet: 3000})).data;
      const out: unknown[] = [];
      let rest = data;
      while (rest.length > 0) { const p = parseResponse(rest); out.push(normalise(p, where)); rest = p.rest; }
      return out;
    };
    const pipelined = await many(where.port);
    assert.equal((pipelined as unknown[]).length, 5);
    assert.deepEqual(await many(frontPort), pipelined, 'pipelined');

    // server.py writes the mailbox, the front reads it.
    restore();
    r = await call(where.port, 'POST', '/api/agent-mail/@self/send', agent('agent1'),
      {target: 'agent2', target_created: CREATED.agent2, kind: 'message', text: 'third'});
    assert.equal(r.status, 200);
    const box = `/api/agent-mail/messages?session=agent2&created=${CREATED.agent2}`;
    const viaPython = await call(where.port, 'GET', box, cookie);
    const viaFront = await call(frontPort, 'GET', box, cookie);
    assert.equal(viaFront.status, 200);
    assert.deepEqual(viaFront.body.toString(), viaPython.body.toString(), 'the front reads what server.py wrote');
    assert.match(viaFront.body.toString(), /"text": "third"/);
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    host?.server.close();
    removeScratch(where.scratch);
  }
});

// The same vectors on the deployed pair: mesh-web itself (the production composition) with server.py behind it
// (MESH_FRONT=1, MESH_FRONT_OWNS_STATE=1) on one configuration directory, server.py on its own on another, each with
// its own scripted PTY host. The mailbox server.py wrote on its directory is copied to the pair's, and both are put
// back to those bytes before each request.
test('the G4 and G7a routes on the deployed pair, against server.py on its own directory', {timeout: 600_000}, async () => {
  const oracle = await scratchHome('front-g4-g7a-oracle-');
  const deployed = await scratchHome('front-g4-g7a-pair-');
  let python: ChildProcess | undefined;
  let mesh: Pair | undefined;
  const hosts: Host[] = [];
  try {
    for (const where of [oracle, deployed]) {
      const tools = programs(where.scratch);
      Object.assign(where.env, {MESH_MESH_HISTORY_CMD: tools.history, MESH_MESH_PLATFORM_CMD: tools.platform});
      hosts.push(await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock')));
    }
    const started = await runServer(oracle);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(oracle.confDir, 'token'), 'utf8').trim();
    fs.mkdirSync(deployed.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(deployed.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(deployed.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const agent = (name: 'agent1' | 'agent2'): string => credentials(name, token);
    const cookie = `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`;

    // the mailbox every vector starts from, written by server.py on its own directory (as in the test above)
    let r = await call(oracle.port, 'POST', '/api/agent-mail/@self/send', agent('agent1'),
      {target: 'agent2', target_created: CREATED.agent2, kind: 'message', text: 'Hello <agent2> é'});
    assert.equal(r.status, 200, r.body.toString());
    const first = JSON.parse(r.body.toString()).receipt.id as string;
    r = await call(oracle.port, 'POST', '/api/agent-mail/@self/read', agent('agent2'), {message_id: first});
    assert.equal(r.status, 202, r.body.toString());
    r = await call(oracle.port, 'POST', '/api/agent-mail/@self/send', agent('agent2'),
      {target: 'agent1', target_created: CREATED.agent1, kind: 'task', text: 'Hi'});
    assert.equal(r.status, 200, r.body.toString());
    const second = JSON.parse(r.body.toString()).receipt.id as string;
    r = await call(oracle.port, 'POST', '/api/agent-mail/@self/read', agent('agent1'), {message_id: second});
    assert.equal(r.status, 202, r.body.toString());
    const pending = JSON.parse(r.body.toString()).pending.id as string;
    r = await call(oracle.port, 'POST', `/api/agent-mail/consent/${pending}/decision`, cookie, {decision: 'always'});
    assert.equal(r.status, 200, r.body.toString());
    const mailbox = (where: Scratch): string => path.join(where.confDir, 'agent-mail.json');
    for (let previous = ''; ;) {
      await new Promise(resolve => setTimeout(resolve, 400));
      const now = fs.readFileSync(mailbox(oracle), 'utf8');
      if (now === previous) break;
      previous = now;
    }
    const fixture = fs.readFileSync(mailbox(oracle));
    const restore = (where: Scratch): void => {
      fs.writeFileSync(`${mailbox(where)}.fixture`, fixture, {mode: 0o600});
      fs.renameSync(`${mailbox(where)}.fixture`, mailbox(where));
      for (const name of fs.readdirSync(where.confDir))
        if (name.includes('.corrupt-')) fs.rmSync(path.join(where.confDir, name));
    };
    restore(deployed);
    mesh = await startRealPair(deployed);
    await assertBackendBehind(deployed.port, token);

    const failures: string[] = [];
    for (const v of VECTORS) {
      const request = requestOf(v, token);
      const observe = async (where: Scratch, host: Host): Promise<unknown> => {
        restore(where);
        host.mode.value = v.host ?? 'normal';
        fs.writeFileSync(path.join(where.confDir, 'flow-mode'), v.flow ?? 'ok');
        const {data} = await exchange(where.port, request, {quiet: 3000});
        let parsed: unknown;
        try { parsed = normalise(parseResponse(data, v.method === 'HEAD'), where); }
        catch (error) { parsed = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
        return {response: parsed, mailbox: fs.existsSync(mailbox(where)) ? fs.readFileSync(mailbox(where), 'utf8') : null};
      };
      const expected = await observe(oracle, hosts[0]!);
      const actual = await observe(deployed, hosts[1]!);
      try { assert.deepEqual(actual, expected); }
      catch {
        const [a, b] = [actual, expected] as {response: unknown; mailbox: unknown}[];
        failures.push(`${v.name}: ${a!.mailbox === b!.mailbox ? '' : '(the mailboxes differ) '}\n` +
          `  python ${JSON.stringify(b!.response).slice(0, 700)}\n  pair   ${JSON.stringify(a!.response).slice(0, 700)}`);
      }
    }
    for (const h of hosts) h.mode.value = 'normal';
    assert.deepEqual(failures, [], failures.join('\n'));
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    for (const h of hosts) h.server.close();
    removeScratch(oracle.scratch);
    removeScratch(deployed.scratch);
  }
});

test('owner consent refuses a future mailbox with HTTP 503 and preserves its bytes', {timeout: 30_000}, async () => {
  const oracle = await scratchHome('front-g4-consent-oracle-');
  const deployed = await scratchHome('front-g4-consent-pair-');
  const mailbox = (where: Scratch): string => path.join(where.confDir, 'agent-mail.json');
  const bytes = Buffer.from('{"version":99,"future":[]}\n');
  let python: ChildProcess | undefined;
  let mesh: Pair | undefined;
  const hosts: Host[] = [];
  try {
    for (const where of [oracle, deployed]) {
      const tools = programs(where.scratch);
      Object.assign(where.env, {MESH_MESH_HISTORY_CMD: tools.history, MESH_MESH_PLATFORM_CMD: tools.platform});
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(mailbox(where), bytes, {mode: 0o600});
      hosts.push(await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock')));
    }
    const started = await runServer(oracle);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(oracle.confDir, 'token'), 'utf8').trim();
    fs.writeFileSync(path.join(deployed.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(deployed.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    mesh = await startRealPair(deployed);
    await assertBackendBehind(deployed.port, token);

    let expected: ReturnType<typeof normalise> | undefined;
    for (const [server, where] of [['Python', oracle], ['OCaml', deployed]] as const) {
      const response = await call(where.port, 'GET', '/api/agent-mail/consent', credentials('cookie', token));
      assert.equal(response.status, 503, `${server}: ${response.body.toString()}`);
      assert.match(response.body.toString(), /newer version/);
      assert.deepEqual(fs.readFileSync(mailbox(where)), bytes, `${server} preserves the original mailbox`);
      const actual = normalise(response, where);
      if (expected) assert.deepEqual(actual, expected);
      else expected = actual;
    }
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    for (const h of hosts) h.server.close();
    removeScratch(oracle.scratch);
    removeScratch(deployed.scratch);
  }
});
