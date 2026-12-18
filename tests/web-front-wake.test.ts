// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The agent mail routes that write the mailbox or wake an agent, answered on mesh-web's wake owner
// (ocaml/web/mail_wake.ml, mail_routes.ml), with POST /api/event, on a scripted PTY host.
//
// The server gets a fixed sequence of requests. After each one the test waits until it is quiet, then observes:
// the response (status, headers but date/server/connection, body), the mailbox file, the flow journal its
// mesh-history helper received, and the notices (notify_if, cancel_submit) its PTY host received. Each observation
// must equal the one recorded in tests/fixtures/golden/web-front-wake.json, which holds server.py's. Identifiers
// are random and dates are the clock's: each 32-digit identifier is replaced by its order of appearance, and each
// number within a day of now by <t>. The Pi stream is read on a raw socket, chunk for chunk, with one heartbeat and
// the end at shutdown. The open queue's agent routes are checked by their answers; the queue itself by
// tests/front-open-queue-vectors.test.ts. MESH_WRITE_VECTORS=1 rewrites the file from the server the harness starts.
// The other tests run the test servers front_wake_web and front_pi_closing_web on their own.
import assert from 'node:assert/strict';
import {execFile, spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_WAKE_WEB = nativeProbe('MESH_FRONT_WAKE_WEB');
const GOLDEN = path.join(GOLDEN_DIR, 'web-front-wake.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const CAPABLE = ['agent_wake_v1', 'human_input_lease_v1'];

const nonce = (c: string): string => c.repeat(32);
const item = (name: string, created: number, meta: Record<string, unknown>, extra: Record<string, unknown> = {}):
  Record<string, unknown> => ({name, pid: 4242, cwd: '/tmp', created, activity: created + 1, attached: 0, meta, ...extra});
const LISTING = [
  item('agent1', 1_700_000_000.5, {nonce: nonce('a'), agent: 'claude'}, {pty_capabilities: CAPABLE}),
  item('agent2', 1_700_000_001, {nonce: nonce('b'), agent: 'shell', known_agent: 'codex'}),
  item('shell1', 1_700_000_002.25, {nonce: nonce('c'), agent: 'shell'}),
  item('pi1', 1_700_000_003, {nonce: nonce('d'), agent: 'pi'}),
  item('gem1', 1_700_000_004, {nonce: nonce('e'), agent: 'gemini'}, {pty_capabilities: ['agent_wake_v1']}),
  item('agent3', 1_700_000_005, {nonce: nonce('f'), agent: 'claude'}, {pty_capabilities: [...CAPABLE, 'x']}),
  item('pi2', 1_700_000_006, {nonce: nonce('7'), agent: 'pi'}),
];
const NONCES: Record<string, string> = Object.fromEntries(LISTING.map(i => [i.name, (i.meta as {nonce: string}).nonce]));
const CREATED: Record<string, number> = Object.fromEntries(LISTING.map(i => [i.name, i.created as number]));

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

function credentials(auth: string, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  if (auth in NONCES) return `Authorization: MeshSession ${sessionToken(token, auth, NONCES[auth]!)}\r\n`;
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'cookie-and-bearer': return `Cookie: mesh_auth=${cookie}\r\nAuthorization: Bearer ${token}\r\n`;
    case 'dead-session': return `Authorization: MeshSession ${sessionToken(token, 'gone1', nonce('c'))}\r\n`;
    case 'forged-session': return `Authorization: MeshSession ms1.agent1.${nonce('a')}.${'0'.repeat(64)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

type Step = {name: string; auth: string; method?: string; path: string; body?: string | Buffer; contentType?: string;
  // the step's body (and a decision's path) built from what this server answered before
  build?: (s: Known) => string};
type Known = {pending?: string; message?: string; policy?: string; inbox?: string[]};

function requestOf(step: Step, token: string, body: Buffer | undefined, keepAlive = false): Buffer {
  const head = `${step.method ?? 'POST'} ${step.path} HTTP/1.1\r\nHost: ${HOST}\r\n` + credentials(step.auth, token) +
    (body === undefined ? '' : `Content-Type: ${step.contentType ?? 'application/json'}\r\nContent-Length: ${body.length}\r\n`) +
    (keepAlive ? '' : 'Connection: close\r\n') + '\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body ?? Buffer.alloc(0)]);
}

const frame = (kind: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

type Host = {server: net.Server; notices: string[]; last: {at: number}};

/** One server's PTY host: the listing, and every notice accepted and logged. */
async function scriptedHost(socketPath: string): Promise<Host> {
  const notices: string[] = [];
  const last = {at: Date.now()};
  const answer = (socket: net.Socket, raw: Buffer): void => {
    let request: Record<string, unknown> = {};
    try { request = JSON.parse(raw.toString('utf8')); } catch { /* an unknown op */ }
    const json = (value: unknown): void => { socket.end(frame('C', Buffer.from(JSON.stringify(value)))); };
    if (request.op === 'list') return json(LISTING);
    if (request.op === 'notify_if' || request.op === 'cancel_submit') {   // not server.py's update watcher
      last.at = Date.now();
      notices.push(raw.toString('utf8'));
    }
    if (request.op === 'notify_if')
      return json({ok: true, accepted: true});
    if (request.op === 'cancel_submit') return json({ok: true, cancelled: false});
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
  return {server, notices, last};
}

/** mesh-history: --flow-write appends its input to <conf>/flow.log. */
function history(dir: string): string {
  const program = path.join(dir, 'mesh-history');
  fs.writeFileSync(program, `#!/bin/sh
[ "$1" = --flow-write ] || { cat >/dev/null; exit 0; }
cat >>"$MESH_CONF_DIR/flow.log"; printf '\\n' >>"$MESH_CONF_DIR/flow.log"; printf '{"ok":true}\\n'
`, {mode: 0o700});
  return program;
}

/** One server's view, with its own identifier numbering. */
class Side {
  ids = new Map<string, string>();
  readonly name: string;
  readonly port: number;
  readonly where: Scratch;
  readonly host: Host;
  constructor(name: string, port: number, where: Scratch, host: Host) {
    this.name = name; this.port = port; this.where = where; this.host = host;
  }
  canon(text: string): string {
    const now = Date.now() / 1000;
    return text.replace(/[0-9a-f]{32}/g, id => {
      if (!this.ids.has(id)) this.ids.set(id, `<id${this.ids.size}>`);
      return this.ids.get(id)!;
    }).replace(/-?\d+(\.\d+)?(e[+-]?\d+)?/g, n =>
      // a date of now, written as the shortest text that reads back as the same float (Python's repr)
      (Math.abs(Number(n) - now) < 86_400 && String(Number(n)) === n ? '<t>' : n));
  }
  real(alias: string): string {
    for (const [id, a] of this.ids) if (a === alias) return id;
    return alias;   // an alias that is not an id (the vectors' own text)
  }
  file(name: string): string | null {
    const file = path.join(this.where.confDir, name);
    return fs.existsSync(file) ? this.canon(fs.readFileSync(file, 'utf8')) : null;
  }
}

type Normal = {status: number; headers: [string, string][]; body: string};
// A date's digits vary from one call to the next: content-length is compared as "the body's length".
const normalise = (side: Side, response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name))
    .map(([name, value]): [string, string] =>
      [name, name === 'content-length' && Number(value) === response.body.length ? '<length of the body>' : value])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: side.canon(response.body.toString('utf8')),
});

async function startWakeFront(env: NodeJS.ProcessEnv, port: number, executable = FRONT_WAKE_WEB) {
  let output = '';
  const child = spawn(executable, [path.join(REPO, 'static')], {env, stdio: ['pipe', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise(resolve => child.on('close', resolve));
    child.kill('SIGTERM');
    await closed;
  };
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) break;
    if (output.includes('mesh-web on') && await accepts(port)) return {child, stop, output: () => output};
    await sleep(25);
  }
  await stop();
  throw new Error(`front_wake_web did not listen:\n${output}`);
}

/** Until the side's host has had no notice for 500 ms and its mailbox no longer changes. */
async function quiet(side: Side): Promise<void> {
  const mailbox = path.join(side.where.confDir, 'agent-mail.json');
  let previous = '';
  for (let i = 0; i < 60; i += 1) {
    await sleep(150);
    const now = fs.existsSync(mailbox) ? fs.readFileSync(mailbox, 'utf8') : '';
    if (now === previous && Date.now() - side.host.last.at > 500) return;
    previous = now;
  }
}

/** A raw keep-alive connection that keeps every byte it receives. */
function openStream(port: number, request: Buffer): {data: () => Buffer; closed: () => boolean; socket: net.Socket} {
  const chunks: Buffer[] = [];
  let ended = false;
  const socket = net.connect({host: '127.0.0.1', port}, () => socket.write(request));
  socket.on('data', chunk => chunks.push(chunk));
  socket.on('end', () => { ended = true; });
  socket.on('error', () => { ended = true; });
  return {data: () => Buffer.concat(chunks), closed: () => ended, socket};
}

/** The stream's body: the head's status line and the chunks, decoded, each one framed. */
function chunks(side: Side, data: Buffer): {head: string; chunks: string[]; rest: string} {
  const text = data.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  if (end < 0) return {head: side.canon(text), chunks: [], rest: ''};
  const headLines = text.slice(0, end).split('\r\n');
  const head = [headLines[0]!, ...headLines.slice(1).filter(l => !VOLATILE.has(l.split(':')[0]!.toLowerCase())).sort()].join('\n');
  const out: string[] = [];
  let i = end + 4;
  while (i < text.length) {
    const eol = text.indexOf('\r\n', i);
    if (eol < 0) break;
    const size = parseInt(text.slice(i, eol), 16);
    if (Number.isNaN(size) || eol + 2 + size + 2 > text.length) break;
    out.push(`${text.slice(i, eol)}|${side.canon(text.slice(eol + 2, eol + 2 + size))}|${JSON.stringify(text.slice(eol + 2 + size, eol + 4 + size))}`);
    i = eol + 4 + size;
  }
  return {head, chunks: out, rest: text.slice(i)};
}

test('a closing native Pi wake stream ends and rejects reconnection with HTTP 503', {timeout: 20_000}, async () => {
  const where = await scratchHome('front-pi-closing-');
  const token = 'w'.repeat(40);
  let host: Host | undefined;
  let front: Awaited<ReturnType<typeof startWakeFront>> | undefined;
  let stream: ReturnType<typeof openStream> | undefined;
  try {
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    front = await startWakeFront(where.env, where.port, nativeProbe('MESH_FRONT_PI_CLOSING_WEB'));
    const request = (route: string) => requestOf({name: route, auth: 'pi1', method: 'GET', path: route}, token, undefined);
    const route = '/api/agent-mail/@self/pi-wakes';
    const call = async (target: string) => parseResponse((await exchange(where.port, request(target))).data);
    stream = openStream(where.port, request(route));
    await waitFor('the native stream announces readiness', 3000, () => stream!.data().includes('{"ready":true}'));
    assert.equal((await call(route)).status, 409);

    front.child.stdin.end('close\n');
    await waitFor('the native stream body closes', 3000, () => stream!.closed());
    const first = parseResponse(stream.data());
    assert.equal(first.status, 200);
    assert.deepEqual(JSON.parse(first.body.toString('utf8')), {ready: true});
    assert.equal((await call(route)).status, 503);
    assert.equal((await call('/api/agent-mail/@self/peers')).status, 200, 'the authenticated listener stays live');
  } finally {
    stream?.socket.destroy();
    await front?.stop();
    host?.server.close();
    removeScratch(where.scratch);
  }
});

test('the wake owner answers the agent mail routes as recorded', {timeout: 600_000}, async t => {
  const where = await scratchHome('front-wake-');
  let server: ChildProcess | undefined;
  let host: Host | undefined;
  try {
    Object.assign(where.env, {MESH_MESH_HISTORY_CMD: history(where.scratch)});
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    const started = await runServer(where);
    server = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const generation = path.join(where.confDir, 'cookie-generation');
    if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
    const S = new Side('server', where.port, where, host);
    const recorded = (WRITE ? {} : JSON.parse(fs.readFileSync(GOLDEN, 'utf8'))) as Record<string, unknown>;
    const observed: Record<string, unknown> = {};
    const keep = (name: string, value: unknown): void => {
      assert.ok(!Object.hasOwn(observed, name), `one observation per name: ${name}`);
      observed[name] = JSON.parse(JSON.stringify(value));
    };

    const json = (value: unknown): string => JSON.stringify(value);
    const send = (from: string, to: string, extra: Record<string, unknown> = {}): Step =>
      ({name: `send ${from} -> ${to} ${json(extra)}`, auth: from, path: '/api/agent-mail/@self/send',
        body: json({target: to, target_created: CREATED[to], kind: 'message', text: `from ${from}`, ...extra})});
    const ev = (type: string): string => json({v: 0, type, id: 'w1', detail: {source: 'claude'}});
    const MB = 'x'.repeat(1024 * 1024);
    const steps: Step[] = [
      // authentication: unchanged, judged before the handler
      {name: 'inbox: no credential', auth: 'none', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'inbox: master bearer', auth: 'bearer', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'inbox: forged', auth: 'forged-session', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'inbox: dead session', auth: 'dead-session', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'overview: bearer', auth: 'bearer', method: 'GET', path: '/api/agent-mail/overview'},
      {name: 'overview: session', auth: 'agent1', method: 'GET', path: '/api/agent-mail/overview'},
      {name: 'overview: cookie and bearer', auth: 'cookie-and-bearer', method: 'GET', path: '/api/agent-mail/overview'},
      {name: 'revoke: session', auth: 'agent1', path: '/api/agent-mail/consent/revoke', body: json({policy_id: 'a'.repeat(32)})},
      {name: 'decision: bearer', auth: 'bearer', path: `/api/agent-mail/consent/${'a'.repeat(32)}/decision`, body: json({decision: 'yes'})},
      {name: 'pi-wakes: cookie', auth: 'cookie', method: 'GET', path: '/api/agent-mail/@self/pi-wakes'},
      // the open queue's agent commands: the answer only (pages read the queue from /api/sessions)
      {name: 'board open', auth: 'shell1', path: '/api/board/@self/open'},
      {name: 'board open: again', auth: 'shell1', path: '/api/board/@self/open'},
      {name: 'board open: a body', auth: 'agent1', path: '/api/board/@self/open', body: '{}'},
      {name: 'board open: empty body', auth: 'agent1', path: '/api/board/@self/open', body: ''},
      {name: 'board open: bearer', auth: 'bearer', path: '/api/board/@self/open'},
      {name: 'board refresh', auth: 'agent1', path: '/api/board/@self/refresh'},
      {name: 'board refresh: a body', auth: 'agent1', path: '/api/board/@self/refresh', body: 'x'},
      {name: 'demo open', auth: 'pi1', path: '/api/demo-scene/@self/open'},
      {name: 'demo open: a body', auth: 'pi1', path: '/api/demo-scene/@self/open', body: json({demo_id: 'd'})},
      {name: 'demo open: cookie', auth: 'cookie', path: '/api/demo-scene/@self/open'},
      // the routes' own refusals
      {name: 'inbox: query', auth: 'agent1', method: 'GET', path: '/api/agent-mail/@self/inbox?x=1'},
      {name: 'inbox: shell', auth: 'shell1', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'inbox: empty', auth: 'agent1', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'send: not json', auth: 'agent2', path: '/api/agent-mail/@self/send', body: '{"target":'},
      {name: 'send: not an object', auth: 'agent2', path: '/api/agent-mail/@self/send', body: '[1]'},
      {name: 'send: empty body', auth: 'agent2', path: '/api/agent-mail/@self/send', body: ''},
      {name: 'send: over 1 MiB', auth: 'agent2', path: '/api/agent-mail/@self/send', body: json({text: MB})},
      {name: 'send: extra field', auth: 'agent2', path: '/api/agent-mail/@self/send',
        body: json({target: 'agent1', target_created: CREATED.agent1, kind: 'message', text: 'x', more: 1})},
      {name: 'send: missing field', auth: 'agent2', path: '/api/agent-mail/@self/send', body: json({target: 'agent1'})},
      send('agent2', 'bad name!'),
      send('agent2', 'agent1', {target_created: '1700000000.5'}),
      send('agent2', 'agent1', {target_created: true}),
      send('agent2', 'agent1', {target_created: 1_700_000_000}),
      send('agent2', 'nobody'),
      send('shell1', 'agent1'),
      send('agent2', 'agent2'),
      send('agent2', 'agent1', {kind: 'note'}),
      send('agent2', 'agent1', {kind: 5}),
      send('agent2', 'agent1', {kind: ['message']}),
      send('agent2', 'agent1', {text: 7}),
      send('agent2', 'agent1', {text: ''}),
      send('agent2', 'agent1', {text: 'y'.repeat(8193)}),
      {name: 'send: duplicate key, last wins', auth: 'agent2', path: '/api/agent-mail/@self/send',
        body: `{"target":"nobody","target":"agent1","target_created":${CREATED.agent1},"kind":"task","text":"dup"}`},
      // agent1 finished a turn: a wake may be typed
      {name: 'event: agent1 done', auth: 'agent1', path: '/api/event', build: () => ev('done')},
      send('agent2', 'agent1'),
      {name: 'inbox: agent1', auth: 'agent1', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'read: not an id', auth: 'agent1', path: '/api/agent-mail/@self/read', body: json({message_id: 'x'})},
      {name: 'read: a number', auth: 'agent1', path: '/api/agent-mail/@self/read', body: json({message_id: 5})},
      {name: 'read: extra field', auth: 'agent1', path: '/api/agent-mail/@self/read', body: json({message_id: 'x', y: 1})},
      {name: 'read: unknown', auth: 'agent1', path: '/api/agent-mail/@self/read', body: json({message_id: 'f'.repeat(32)})},
      {name: 'read: pending', auth: 'agent1', path: '/api/agent-mail/@self/read', build: k => json({message_id: k.message})},
      {name: 'read: pending again', auth: 'agent1', path: '/api/agent-mail/@self/read', build: k => json({message_id: k.message})},
      {name: 'overview', auth: 'cookie', method: 'GET', path: '/api/agent-mail/overview'},
      {name: 'overview: query', auth: 'cookie', method: 'GET', path: '/api/agent-mail/overview?a'},
      {name: 'decision: not an id', auth: 'cookie', path: '/api/agent-mail/consent/xyz/decision', body: json({decision: 'yes'})},
      {name: 'decision: unknown', auth: 'cookie', path: `/api/agent-mail/consent/${'e'.repeat(32)}/decision`, body: json({decision: 'yes'})},
      {name: 'decision: maybe', auth: 'cookie', path: '', build: () => json({decision: 'maybe'})},
      {name: 'decision: a number', auth: 'cookie', path: '', build: () => json({decision: 1})},
      {name: 'decision: a list', auth: 'cookie', path: '', build: () => json({decision: ['yes']})},
      {name: 'decision: extra', auth: 'cookie', path: '', build: () => json({decision: 'yes', x: 1})},
      {name: 'decision: yes (the wake is typed)', auth: 'cookie', path: '', build: () => json({decision: 'yes'})},
      {name: 'decision: again', auth: 'cookie', path: '', build: () => json({decision: 'yes'})},
      {name: 'read: granted once', auth: 'agent1', path: '/api/agent-mail/@self/read', build: k => json({message_id: k.message})},
      {name: 'read: once is spent', auth: 'agent1', path: '/api/agent-mail/@self/read', build: k => json({message_id: k.message})},
      {name: 'reply: unknown', auth: 'agent1', path: '/api/agent-mail/@self/reply', body: json({message_id: 'f'.repeat(32), kind: 'message', text: 'r'})},
      {name: 'reply: kind list', auth: 'agent1', path: '/api/agent-mail/@self/reply', build: k => json({message_id: k.message, kind: {}, text: 'r'})},
      {name: 'reply', auth: 'agent1', path: '/api/agent-mail/@self/reply', build: k => json({message_id: k.message, kind: 'task', text: 'reply é'})},
      {name: 'inbox: agent2', auth: 'agent2', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'ack: not a list', auth: 'agent2', path: '/api/agent-mail/@self/ack', body: json({message_ids: 'x'})},
      {name: 'ack: empty', auth: 'agent2', path: '/api/agent-mail/@self/ack', body: json({message_ids: []})},
      {name: 'ack: a number', auth: 'agent2', path: '/api/agent-mail/@self/ack', body: json({message_ids: [1]})},
      {name: 'ack: not owned', auth: 'agent2', path: '/api/agent-mail/@self/ack', body: json({message_ids: ['f'.repeat(32)]})},
      // a second message, trusted always: pending, then the policy queues it
      send('agent2', 'agent1', {kind: 'task', text: 'second'}),
      {name: 'read: second pending', auth: 'agent1', path: '/api/agent-mail/@self/read', build: k => json({message_id: k.message})},
      {name: 'decision: always', auth: 'cookie', path: '', build: () => json({decision: 'always'})},
      send('agent2', 'agent1', {text: 'third, trusted'}),
      {name: 'inbox: agent1 again', auth: 'agent1', method: 'GET', path: '/api/agent-mail/@self/inbox'},
      {name: 'ack: agent1 all', auth: 'agent1', path: '/api/agent-mail/@self/ack', build: k => json({message_ids: k.inbox})},
      {name: 'overview: after', auth: 'cookie', method: 'GET', path: '/api/agent-mail/overview'},
      {name: 'revoke: not an id', auth: 'cookie', path: '/api/agent-mail/consent/revoke', body: json({policy_id: 3})},
      {name: 'revoke: unknown', auth: 'cookie', path: '/api/agent-mail/consent/revoke', body: json({policy_id: 'e'.repeat(32)})},
      {name: 'revoke: extra', auth: 'cookie', path: '/api/agent-mail/consent/revoke', body: json({policy_id: 'e'.repeat(32), a: 1})},
      {name: 'revoke', auth: 'cookie', path: '/api/agent-mail/consent/revoke', build: k => json({policy_id: k.policy})},
      // a Gemini session without the capability: its wake is claimed and stays
      send('agent2', 'gem1'),
      // agent3 has not finished a turn: its wake is claimed, nothing is typed; its done event triggers the notice
      send('agent2', 'agent3', {text: 'before idle'}),
      {name: 'read: agent3 pending', auth: 'agent3', path: '/api/agent-mail/@self/read', build: k => json({message_id: k.message})},
      {name: 'decision: yes for agent3 (not idle)', auth: 'cookie', path: '', build: () => json({decision: 'yes'})},
      {name: 'event: agent3 done (the notice)', auth: 'agent3', path: '/api/event', build: () => ev('done')},
      {name: 'event: agent3 working', auth: 'agent3', path: '/api/event', build: () => json({v: 0, type: 'working', id: 'w2', detail: {source: 'claude'}})},
      // Pi
      {name: 'pi-wakes: not pi', auth: 'agent1', method: 'GET', path: '/api/agent-mail/@self/pi-wakes'},
      {name: 'pi-wake-ack: not pi', auth: 'agent1', path: '/api/agent-mail/@self/pi-wake-ack', body: json({notification_id: 'a'.repeat(32)})},
      {name: 'pi-wake-ack: bad body', auth: 'pi1', path: '/api/agent-mail/@self/pi-wake-ack', body: json({notification_id: 'A'})},
      {name: 'pi-wake-ack: extra', auth: 'pi1', path: '/api/agent-mail/@self/pi-wake-ack', body: json({notification_id: 'a'.repeat(32), x: 1})},
      {name: 'pi-wake-ack: not json', auth: 'pi1', path: '/api/agent-mail/@self/pi-wake-ack', body: '[]'},
      {name: 'pi-wake-ack: not pending', auth: 'pi1', path: '/api/agent-mail/@self/pi-wake-ack', body: json({notification_id: 'a'.repeat(32)})},
    ];
    // These exchanges check recorded responses. Allow a busy worker to start the
    // first reply without extending the quiet period once bytes arrive.
    const responseWait = {first: 10_000, quiet: 3000};

    // The bodies built from earlier answers: the last pending consent and message, the last policy.
    const state: Record<string, Known> = {server: {}};
    type Seen = {view: Record<string, unknown>; again: () => Record<string, unknown>};
    const observe = async (side: Side, step: Step): Promise<Seen> => {
      const s = state[side.name]!;
      let body: string | Buffer | undefined = step.body;
      let target = step.path;
      if (step.build) {
        body = step.build(s);
        if (step.name.startsWith('decision')) target = `/api/agent-mail/consent/${s.pending}/decision`;
      }
      const before = side.host.notices.length;
      const raw = Buffer.from(body ?? '', 'utf8');
      const {data} = await exchange(side.port, requestOf({...step, path: target}, token, body === undefined ? undefined : raw), responseWait);
      const response = parseResponse(data);
      // sorted(ids): the order of the random identifiers is not compared
      const acknowledged = response.status === 200 && /^\{"acknowledged"/.test(response.body.toString('utf8'))
        ? JSON.parse(response.body.toString('utf8')).acknowledged as string[] : undefined;
      if (acknowledged) {
        assert.deepEqual(acknowledged, [...acknowledged].sort(), `${side.name}: acknowledged sorted`);
        acknowledged.forEach(id => side.canon(id));
        const aliases = acknowledged.map(id => side.canon(id)).sort();
        response.body = Buffer.from(JSON.stringify({acknowledged: aliases}));
      }
      // what the next steps need, before the numbering
      try {
        const reply = JSON.parse(response.body.toString('utf8'));
        if (reply.pending?.id) s.pending = reply.pending.id;
        if (reply.receipt?.id) s.message = reply.receipt.id;
        if (reply.consent?.policy?.id) s.policy = reply.consent.policy.id;
        if (Array.isArray(reply.messages)) s.inbox = reply.messages.map((m: {id: string}) => m.id);
      } catch { /* text */ }
      await quiet(side);
      const answer = normalise(side, response);
      const again = (): Record<string, unknown> => ({response: answer, mailbox: side.file('agent-mail.json'),
        flow: side.file('flow.log'), notices: side.host.notices.slice(before).map(n => side.canon(n))});
      return {view: again(), again};
    };
    for (const step of steps) {
      const seen = await observe(S, step);
      let view = seen.view;
      if (!WRITE && !isDeepStrictEqual(JSON.parse(JSON.stringify(view)), recorded[step.name])) {
        // a dispatcher pass may still be running on a loaded machine: look once more
        await sleep(2000);
        view = seen.again();
      }
      keep(step.name, view);
    }

    // Writers and readers on one keep-alive connection.
    const keepAlive = (step: Step): Buffer => requestOf(step, token, step.body === undefined ? undefined : Buffer.from(step.body as string), true);
    const batch = Buffer.concat([
      keepAlive(send('agent2', 'agent1', {text: 'pipelined'})),
      keepAlive({name: '', auth: 'agent1', method: 'GET', path: '/api/agent-mail/@self/inbox'}),
      keepAlive({name: '', auth: 'cookie', method: 'GET', path: '/api/agent-mail/overview'}),
      keepAlive(send('agent2', 'agent1', {kind: 'nope'})),
      requestOf({name: '', auth: 'agent1', method: 'GET', path: '/api/agent-mail/@self/inbox'}, token, undefined)]);
    const data = (await exchange(S.port, batch, responseWait)).data;
    const out: unknown[] = [];
    let rest = data;
    while (rest.length > 0) { const r = parseResponse(rest); out.push(normalise(S, r)); rest = r.rest; }
    await quiet(S);
    assert.equal(out.length, 5);
    keep('pipelined writers and readers', {out, mailbox: S.file('agent-mail.json')});

    // The Pi stream: ready, a notice, its acknowledgement and the delivery, a second stream refused, a
    // heartbeat after 15 s, the end at shutdown. pi2's stream is dropped by its client: the next write ends it,
    // and pi2 can connect again.
    const pi2 = requestOf({name: 'pi2', auth: 'pi2', method: 'GET', path: '/api/agent-mail/@self/pi-wakes'}, token, undefined, true);
    const dropped = openStream(S.port, pi2);
    await sleep(500);
    assert.match(dropped.data().toString('latin1'), /^HTTP\/1\.1 200/);
    dropped.socket.destroy();
    const streamRequest = requestOf({name: 'pi', auth: 'pi1', method: 'GET', path: '/api/agent-mail/@self/pi-wakes'}, token, undefined, true);
    const stream = openStream(S.port, streamRequest);
    await sleep(1000);
    // A slow decision can span a heartbeat. Ignore only correctly framed ticks
    // observed before the acknowledgement. The next tick must still arrive.
    const tick = '13|{"heartbeat":true}\n|"\\r\\n"';
    let beforeAck = 0;
    const snapshot = () => {
      const c = chunks(S, stream.data());
      c.chunks = c.chunks.filter((line, i) => i >= beforeAck || i === 0 || line !== tick);
      return c;
    };
    const view = () => {
      const {head, chunks} = snapshot();
      return {head, chunks};
    };
    let v = view();
    keep('pi stream: ready', v);
    assert.match(JSON.stringify(v), /ready/);
    const second = await exchange(S.port, requestOf({name: 'pi2', auth: 'pi1', method: 'GET',
      path: '/api/agent-mail/@self/pi-wakes'}, token, undefined), responseWait);
    keep('pi stream: a second one', normalise(S, parseResponse(second.data)));
    assert.equal(parseResponse(second.data).status, 409);
    // agent1 -> pi1, trusted always
    {
      const s = state[S.name]!;
      for (const step of [send('agent1', 'pi1', {text: 'to pi'}), {name: 'read', auth: 'pi1', path: '/api/agent-mail/@self/read', body: ''},
        {name: 'decision', auth: 'cookie', path: '', body: json({decision: 'always'})}]) {
        const body = step.name === 'read' ? json({message_id: s.message}) : step.body as string;
        const target = step.name === 'decision' ? `/api/agent-mail/consent/${s.pending}/decision` : step.path;
        const {data: answer} = await exchange(S.port, requestOf({...step, path: target}, token, Buffer.from(body)), responseWait);
        const reply = JSON.parse(parseResponse(answer).body.toString('utf8'));
        if (reply.pending?.id) s.pending = reply.pending.id;
        if (reply.receipt?.id) s.message = reply.receipt.id;
      }
      await quiet(S);
      // A settled mailbox does not imply the complete notice reached the socket.
      await waitFor('a complete Pi notice', 10_000, () =>
        chunks(S, stream.data()).chunks.some(line => line.includes('"notification_id"')));
    }
    beforeAck = chunks(S, stream.data()).chunks.length;
    v = view();
    keep('pi stream: a notice', v);
    assert.match(JSON.stringify(v), /notification_id/);
    {
      const line = v.chunks.at(-1)!;
      const id = S.real(line.split('|')[1]!.match(/<id\d+>/)![0]);
      const {data: answer} = await exchange(S.port, requestOf({name: 'ack', auth: 'pi1', path: '/api/agent-mail/@self/pi-wake-ack'}, token,
        Buffer.from(json({notification_id: id}))), responseWait);
      await quiet(S);
      keep('pi stream: acknowledged and delivered', {response: normalise(S, parseResponse(answer)), mailbox: S.file('agent-mail.json')});
    }
    beforeAck = chunks(S, stream.data()).chunks.length;
    await waitFor('a heartbeat after acknowledgement', 16_000, () => snapshot().chunks.includes(tick));
    v = view();
    keep('pi stream: heartbeat', v);
    assert.match(JSON.stringify(v), /heartbeat/);
    const reconnected = await exchange(S.port, pi2, {quiet: 1500});
    assert.match(reconnected.data.toString('latin1'), /^HTTP\/1\.1 200[^]*\{"ready":true\}/, 'pi2 connects again');
    await stopServer(server);
    server = undefined;
    await sleep(300);
    keep('pi stream: the end at shutdown', {...snapshot(), closed: stream.closed()});
    stream.socket.destroy();

    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(name => !isDeepStrictEqual(observed[name], recorded[name])).map(name => {
      const e = recorded[name] as Record<string, unknown>, a = observed[name] as Record<string, unknown>;
      const keys = e && typeof e === 'object' && !Array.isArray(e) ? Object.keys(e).filter(k => JSON.stringify(e[k]) !== JSON.stringify(a?.[k])) : [''];
      return `${name}: ${keys.map(k => `${k}\n  recorded ${JSON.stringify(k ? e[k] : e).slice(0, 900)}\n  mesh-web ${JSON.stringify(k ? a?.[k] : a).slice(0, 900)}`).join('\n')}`;
    });
    t.diagnostic(`${Object.keys(recorded).length} observations checked`);
    assert.deepEqual(failures, [], failures.join('\n'));
  } finally {
    if (server) await stopServer(server);
    host?.server.close();
    removeScratch(where.scratch);
  }
});

test('native Pi and MCP mail stay usable while a wake awaits confirmation', {timeout: 20_000}, async () => {
  const where = await scratchHome('front-wake-native-');
  const token = 'w'.repeat(40);
  const base = `http://127.0.0.1:${where.port}/api/agent-mail`;
  const sessionAuth = (name: string) => `MeshSession ${sessionToken(token, name, NONCES[name]!)}`;
  const streamSignal = new AbortController();
  const wakeStreams: {input: Readable; reader: ReturnType<typeof createInterface>}[] = [];
  let host: Host | undefined;
  let front: Awaited<ReturnType<typeof startWakeFront>> | undefined;

  const call = (name: string, route: string, body?: unknown, timeout = 3000): Promise<Response> => {
    const headers = new Headers();
    if (name === 'cookie')
      headers.set('Cookie', `mesh_auth=${crypto.createHmac('sha256', token).update('session-mesh').digest('hex')}`);
    else if (name !== 'none') headers.set('Authorization', sessionAuth(name));
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return fetch(base + route, {
      headers, method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([streamSignal.signal, AbortSignal.timeout(timeout)]),
    });
  };
  const ok = async (result: Promise<Response>) => {
    const response = await result;
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  };

  try {
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    where.env.MESH_MESH_HISTORY_CMD = history(where.scratch);
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    front = await startWakeFront(where.env, where.port);

    const peers = await ok(call('pi1', '/@self/peers'));
    assert.equal(peers.peers[0]?.id, 'agent1');
    const mcp = nativeProbe('MESH_BOARD_MCP_CMD');
    const mcpRequest = [
      {jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'pi-test', version: '1'},
      }},
      {jsonrpc: '2.0', method: 'notifications/initialized', params: {}},
      {jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'mail', arguments: {action: 'send', arguments: {
          target: 'agent1', target_created: CREATED.agent1, kind: 'task', text: 'hello from the real MCP',
        }},
      }},
    ];
    const mcpOutput = await new Promise<string>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {...where.env, MESH_SESSION_TOKEN: sessionToken(token, 'pi1', NONCES.pi1!)};
      delete env.MESH_MCP_TRACE_PLUGIN;
      delete env.MESH_MCP_TRACE_JOURNAL;
      const process = execFile(mcp, [], {env, timeout: 5000, killSignal: 'SIGKILL'}, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr || error.message, {cause: error}));
        else resolve(stdout);
      });
      process.stdin!.on('error', reject);
      process.stdin!.end(mcpRequest.map(request => JSON.stringify(request)).join('\n') + '\n');
    });
    const [initialize, tool] = mcpOutput.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(initialize?.result, mcpOutput);
    assert.equal(tool?.id, 2, mcpOutput);
    assert.equal(tool.result?.isError, false, mcpOutput);
    const sourceInbox = await ok(call('agent1', '/@self/inbox'));
    assert.equal(sourceInbox.messages.length, 1);
    assert.deepEqual(sourceInbox.messages[0].source, {id: 'pi1', created: CREATED.pi1, agent: 'pi'});
    assert.equal('text' in sourceInbox.messages[0], false);

    const wakeRoute = '/@self/pi-wakes';
    const openWake = async (name: string) => {
      const stream = await call(name, wakeRoute, undefined, 9000);
      assert.equal(stream.status, 200, `${name} opens a wake stream`);
      assert.ok(stream.body);
      const input = Readable.fromWeb(stream.body);
      const reader = createInterface({input});
      wakeStreams.push({input, reader});
      const lines = reader[Symbol.asyncIterator]();
      assert.deepEqual(JSON.parse((await lines.next()).value), {ready: true});
      assert.equal((await call(name, wakeRoute)).status, 409, `${name} already has an active stream`);
      return lines;
    };
    assert.equal((await call('none', wakeRoute)).status, 401);
    assert.equal((await call('agent1', wakeRoute)).status, 403);
    const lines = await openWake('pi1');

    const outgoing = {target: 'pi1', target_created: CREATED.pi1, kind: 'task', text: 'first'};
    const sent = await ok(call('agent1', '/@self/send', outgoing));
    const consent = await ok(call('cookie', '/consent'));
    const pending = consent.requests.find((row: {message_id: string}) => row.message_id === sent.receipt.id);
    assert.ok(pending);
    await ok(call('cookie', `/consent/${pending.id}/decision`, {decision: 'yes'}));
    const notice = JSON.parse((await lines.next()).value);
    assert.match(notice.notification_id, /^[0-9a-f]{32}$/);
    assert.equal(notice.count, 1);

    // The second send and both inbox entries must be visible while the first
    // notice is still outstanding. Waking a Pi must not keep the mailbox lock.
    const second = await ok(call('agent1', '/@self/send', {...outgoing, text: 'second'}, 1000));
    const inbox = await ok(call('pi1', '/@self/inbox'));
    assert.deepEqual(inbox.messages.map((row: {id: string}) => row.id).sort(), [sent.receipt.id, second.receipt.id].sort());
    const ackRoute = '/@self/pi-wake-ack';
    assert.equal((await call('agent1', ackRoute, {notification_id: notice.notification_id})).status, 403);
    await openWake('pi2');
    assert.equal((await call('pi2', ackRoute, {notification_id: notice.notification_id})).status, 409);
    assert.deepEqual(await ok(call('pi1', ackRoute, {notification_id: notice.notification_id})), {ok: true});
  } finally {
    for (const {input, reader} of wakeStreams) {
      reader.close();
      input.destroy();
    }
    streamSignal.abort();
    await front?.stop();
    host?.server.close();
    removeScratch(where.scratch);
  }
});

test('native mail reports internal mailbox failures as 500', {timeout: 20_000}, async () => {
  const where = await scratchHome('front-wake-failure-', {MESH_TEST_MAIL_THROW: '1'});
  const token = 'w'.repeat(40);
  let host: Host | undefined;
  let front: Awaited<ReturnType<typeof startWakeFront>> | undefined;
  const status = async (step: Step): Promise<number> => {
    const request = requestOf(step, token, Buffer.from(step.body ?? ''));
    return parseResponse((await exchange(where.port, request, {first: 3000})).data).status;
  };
  try {
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    front = await startWakeFront(where.env, where.port);

    const mail = '/api/agent-mail';
    const id = '0'.repeat(32);
    const post = (name: string, auth: string, route: string, body: unknown): Step =>
      ({name, auth, path: mail + route, body: JSON.stringify(body)});
    const cases = [
      post('read', 'agent2', '/@self/read', {message_id: id}),
      post('reply', 'agent2', '/@self/reply', {message_id: id, kind: 'message', text: 'reply'}),
      post('ack', 'agent2', '/@self/ack', {message_ids: [id]}),
      post('send', 'agent1', '/@self/send', {target: 'agent2', target_created: CREATED.agent2, kind: 'message', text: 'send'}),
      post('decide', 'cookie', `/consent/${id}/decision`, {decision: 'yes'}),
      post('revoke', 'cookie', '/consent/revoke', {policy_id: id}),
    ];
    assert.equal(await status(post('invalid fields', 'agent1', '/@self/send', {})), 400);
    const report = /simulated internal mail invariant failure/g;
    for (const [index, step] of cases.entries()) {
      assert.equal(await status(step), 500, step.name);
      await waitFor(`logged the simulated ${step.name} failure`, 1000,
        () => (front!.output().match(report)?.length ?? 0) === index + 1);
    }
  } finally {
    await front?.stop();
    host?.server.close();
    removeScratch(where.scratch);
  }
});
