// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The G4 and G7a routes answered by mesh-web (ocaml/web/g4_routes.ml, g7a_routes.ml), on a scripted PTY host and
// fake mesh-history and mesh-platform programs. Every vector (tests/web-front-g4-g7a-vectors.json) starts from the
// mailbox server.py wrote (one message from agent1 to agent2, the consent request agent2's read created, one
// standing policy agent1 <-> agent2), recorded in tests/fixtures/golden/web-front-g4-g7a.json and put back before
// each request; each answer (status, fields but those the server writes for itself, body) and the mailbox after it
// must equal the ones recorded there, which hold server.py's. The scratch folder is recorded as <scratch>, a value
// the fake programs inherit from the test run as <run> (but LANG, which the server sets). MESH_WRITE_VECTORS=1
// rewrites the file from the server the harness starts (MESH_HARNESS_BACKEND=python records server.py's answers and mailbox while it exists).
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-g4-g7a.json');
// lengths in the answers (Content-Length, a transcript's bytes) count the scratch folder's path: it is made under
// /tmp, as when the answers were recorded
process.env.TMPDIR = '/tmp';
const FUTURE = path.join(GOLDEN_DIR, 'web-front-g4-g7a-future-mailbox.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';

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
  // SHLVL and _ are set by the shell that runs the program (bash as /bin/sh sets them, dash does not): left out
  fs.writeFileSync(history, `#!/bin/sh
cat >/dev/null
[ "$1" = --flow-read ] || exit 0
mode=$(cat "$MESH_CONF_DIR/flow-mode" 2>/dev/null)
names=$(env | grep -v -e '^SHLVL=' -e '^_=' | cut -d= -f1 | LC_ALL=C sort | tr '\\n' ,)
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

/** A text as recorded: the scratch folder as <scratch>, the test run's PATH (which the fake mesh-history echoes
 * when the server passes it on) as <run>; LANG is the server's own (C.UTF-8), recorded as written. */
function stableText(text: string, where: Scratch): string {
  let out = text.replaceAll(where.scratch, '<scratch>');
  for (const name of ['PATH']) {
    const value = process.env[name];
    if (value) out = out.replaceAll(`"${name.toLowerCase()}":"${value}"`, `"${name.toLowerCase()}":"<run>"`)
      .replaceAll(`\\"${name.toLowerCase()}\\":\\"${value}\\"`, `\\"${name.toLowerCase()}\\":\\"<run>\\"`);
  }
  return out;
}

function normalise(response: Parsed, where: Scratch): {status: number; headers: [string, string][]; body: string} {
  const body = stableText(response.body.toString('latin1'), where);
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]): [string, string] =>
      [name, name === 'content-length' && Number(value) === response.body.length && body !== response.body.toString('latin1') ? '<the body>' : value]);
  return {status: response.status, headers, body};
}

async function call(port: number, method: string, target: string, header: string, body?: unknown): Promise<Parsed> {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const request = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${header}` +
    (body === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\n`) +
    'Connection: close\r\n\r\n';
  return parseResponse((await exchange(port, Buffer.concat([Buffer.from(request, 'latin1'), payload]), {quiet: 5000})).data);
}

test('mesh-web answers the G4 and G7a routes as recorded, on the recorded mailbox', {timeout: 600_000}, async () => {
  const where = await scratchHome('front-g4-g7a-');
  let server: ChildProcess | undefined;
  let host: Host | undefined;
  try {
    const tools = programs(where.scratch);
    Object.assign(where.env, {MESH_MESH_HISTORY_CMD: tools.history, MESH_MESH_PLATFORM_CMD: tools.platform});
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    const started = await runServer(where);
    server = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const cookie = `Cookie: mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}\r\n`;
    const agent = (name: 'agent1' | 'agent2'): string => credentials(name, token);

    host.mode.value = 'list-unintegrated';
    const peers = await call(where.port, 'GET', '/api/agent-mail/@self/peers', agent('agent1'));
    assert.equal(peers.status, 200);
    assert.deepEqual(JSON.parse(peers.body.toString()), {peers: [{id: 'agent2', created: CREATED.agent2, agent: 'codex'},
      {id: 'pi1', created: 1_700_000_004, agent: 'pi'}]}, 'Pi is listed and unintegrated sessions are excluded');
    host.mode.value = 'normal';

    // The mailbox every vector starts from, written by the server: one message from agent1 to agent2, the consent
    // request agent2's read created, and one standing policy agent1 <-> agent2.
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

    // the vectors start from the recorded mailbox (its identifiers and times are the recording's)
    const recorded = WRITE ? undefined : JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    const fixture = WRITE ? fs.readFileSync(mailbox, 'utf8')
      : (recorded!['fixture: agent-mail.json'] as string).replaceAll('<scratch>', where.scratch);
    const observed: Record<string, unknown> = {'fixture: agent-mail.json': stableText(fixture, where)};
    const restore = (): void => {
      // replaced at once: the server's wake dispatcher may read the mailbox meanwhile
      fs.writeFileSync(`${mailbox}.fixture`, fixture, {mode: 0o600});
      fs.renameSync(`${mailbox}.fixture`, mailbox);
      for (const name of fs.readdirSync(where.confDir))
        if (name.includes('.corrupt-')) fs.rmSync(path.join(where.confDir, name));
    };

    for (const v of VECTORS) {
      assert.ok(!Object.hasOwn(observed, v.name), `two vectors named ${v.name}`);
      restore();
      host.mode.value = v.host ?? 'normal';
      fs.writeFileSync(path.join(where.confDir, 'flow-mode'), v.flow ?? 'ok');
      const {data} = await exchange(where.port, requestOf(v, token), {quiet: 3000});
      let parsed: unknown;
      try { parsed = normalise(parseResponse(data, v.method === 'HEAD'), where); }
      catch (error) { parsed = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
      observed[v.name] = {response: parsed, mailbox: fs.existsSync(mailbox) ? stableText(fs.readFileSync(mailbox, 'utf8'), where) : null};
    }
    host.mode.value = 'normal';

    // several requests on one connection
    restore();
    const byName = (name: string): Buffer => requestOf(VECTORS.find(v => v.name === name)!, token);
    const batch = Buffer.concat([keepAlive(byName('peers: agent1')), keepAlive(byName('notes: announced')),
      keepAlive(byName('messages: agent2')), keepAlive(byName('flow: events')), byName('consent: projection')]);
    const pipelined: unknown[] = [];
    for (let rest = (await exchange(where.port, batch, {quiet: 3000})).data; rest.length > 0;) {
      const p = parseResponse(rest);
      pipelined.push(normalise(p, where));
      rest = p.rest;
    }
    assert.equal(pipelined.length, 5);
    observed['pipelined'] = pipelined;

    if (WRITE) fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
    else {
      assert.deepEqual(Object.keys(observed), Object.keys(recorded!), 'the requests are the recorded ones');
      const failures = Object.keys(recorded!).filter(key => !isDeepStrictEqual(observed[key], recorded![key])).map(key => {
        const [a, b] = [observed[key], recorded![key]] as {response?: unknown; mailbox?: unknown}[];
        return `${key}: ${a?.mailbox === b?.mailbox ? '' : '(the mailboxes differ) '}\n` +
          `  recorded ${JSON.stringify(b?.response ?? b).slice(0, 700)}\n  mesh-web ${JSON.stringify(a?.response ?? a).slice(0, 700)}`;
      });
      assert.deepEqual(failures, [], failures.join('\n'));
    }

    // the server writes the mailbox, and reads what it wrote
    restore();
    r = await call(where.port, 'POST', '/api/agent-mail/@self/send', agent('agent1'),
      {target: 'agent2', target_created: CREATED.agent2, kind: 'message', text: 'third'});
    assert.equal(r.status, 200);
    const box = await call(where.port, 'GET', `/api/agent-mail/messages?session=agent2&created=${CREATED.agent2}`, cookie);
    assert.equal(box.status, 200);
    assert.match(box.body.toString(), /"text": "third"/);
  } finally {
    if (server) await stopServer(server);
    host?.server.close();
    removeScratch(where.scratch);
  }
});

test('owner consent refuses a future mailbox with HTTP 503 and preserves its bytes', {timeout: 30_000}, async () => {
  const where = await scratchHome('front-g4-consent-');
  const mailbox = path.join(where.confDir, 'agent-mail.json');
  const bytes = Buffer.from('{"version":99,"future":[]}\n');
  let server: ChildProcess | undefined;
  let host: Host | undefined;
  try {
    const tools = programs(where.scratch);
    Object.assign(where.env, {MESH_MESH_HISTORY_CMD: tools.history, MESH_MESH_PLATFORM_CMD: tools.platform});
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(mailbox, bytes, {mode: 0o600});
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    const started = await runServer(where);
    server = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const response = await call(where.port, 'GET', '/api/agent-mail/consent', credentials('cookie', token));
    assert.equal(response.status, 503, response.body.toString());
    assert.match(response.body.toString(), /newer version/);
    assert.deepEqual(fs.readFileSync(mailbox), bytes, 'the original mailbox is preserved');
    // the whole answer, as server.py gave it
    const answer = normalise(response, where);
    if (WRITE) fs.writeFileSync(FUTURE, `${JSON.stringify(answer, null, 1)}\n`);
    else assert.deepEqual(answer, JSON.parse(fs.readFileSync(FUTURE, 'utf8')), 'the refusal as recorded');
  } finally {
    if (server) await stopServer(server);
    host?.server.close();
    removeScratch(where.scratch);
  }
});
