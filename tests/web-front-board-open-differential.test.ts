// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The routes that write to the queue and the registry the listing serves, answered by the front on its
// state hub (ocaml/web/g2_routes.ml write_routes, g3_routes.ml opens_routes, web/test/front_listing_web.exe)
// against server.py: PUT /api/board/@self and /api/board/{name}, the two board revision/restore routes,
// POST /api/demo-scene/@self/open-named, POST /api/open and POST /api/stat. Every vector, sent to server.py
// on its port and to the front, must get the same status, fields and body, byte for byte. The front runs
// WITHOUT server.py behind it: a forwarded request is answered 502, so an equal answer proves the front
// answered it, refusals included. Each side has its own scripted PTY host, its own stores seeded the same
// way and its own home with the same documents. The vectors run in order.
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_LISTING_WEB = nativeProbe('MESH_FRONT_LISTING_WEB');
const HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = 'ab'.repeat(16);
const CREATED = 1_700_000_000.5;
const OTHER = 1_700_000_001;
const BROADCAST_DOC = 'notes/open-broadcast.md';
const VIEW_LINK_TTL_SECONDS = 12 * 60 * 60;
const LISTING = (flip: number): unknown[] => [
  {name: 'agent1', created: CREATED, meta: {nonce: NONCE}},
  {name: 'b1', created: OTHER},
  {name: 'flip', created: flip},
];

type Host = {server: net.Server; flips: number};
const frame = (payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write('C', 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

async function scriptedHost(socketPath: string): Promise<Host> {
  const host: Host = {server: undefined as unknown as net.Server, flips: 0};
  host.server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      if (pending.length < 5 || pending.length < 5 + pending.readUInt32BE(1)) return;
      let request: Record<string, unknown> = {};
      try { request = JSON.parse(pending.subarray(5, 5 + pending.readUInt32BE(1)).toString('utf8')); } catch { /* unknown */ }
      host.flips += 1;
      socket.end(frame(Buffer.from(JSON.stringify(request.op === 'list' ? LISTING(1_700_000_100 + host.flips)
        : {error: `unknown op ${String(request.op)}`}))));
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  await new Promise<void>(resolve => host.server.listen(socketPath, () => resolve()));
  return host;
}

function sessionToken(master: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  return `ms1.agent1.${NONCE}.${crypto.createHmac('sha256', key).update(`ms1\0agent1\0${NONCE}`).digest('hex')}`;
}

type Auth = 'owner' | 'agent' | 'none' | 'wrong-bearer' | 'forged-token';
type Vector = {name: string; method: string; path: string; auth: Auth; body?: string | Buffer; origin?: string;
  ver?: true; known?: {python: number; front: number}};

function credentials(auth: Auth, token: string): string {
  switch (auth) {
    case 'owner': return `Authorization: Bearer ${token}\r\n`;
    case 'agent': return `Authorization: MeshSession ${sessionToken(token)}\r\n`;
    case 'none': return '';
    case 'wrong-bearer': return 'Authorization: Bearer nope\r\n';
    case 'forged-token': return `Authorization: MeshSession ${sessionToken(token).replace(/.$/, c => (c === '0' ? '1' : '0'))}\r\n`;
  }
}

type Side = {where: Scratch; host: Host; id: string; front?: ChildProcess; output?: () => string};

function requestOf(v: Vector, token: string, side: Side, ver: number, keep = false): Buffer {
  const fill = (s: string): string => s.replaceAll('{ID}', side.id).replaceAll('{VER}', String(ver))
    .replaceAll('{HOME}', side.where.home);
  const body = v.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(v.body) ? v.body : Buffer.from(fill(v.body), 'utf8');
  const head = `${v.method} ${fill(v.path)} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth, token)}` +
    (v.origin ? `Origin: ${v.origin}\r\n` : '') + (v.body !== undefined ? `Content-Length: ${body.length}\r\n` : '') +
    (keep ? '' : 'Connection: close\r\n') + '\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

const doc = (version: number, id = 'e'): string => JSON.stringify({elements: [{id, type: 'rectangle', version: 1}],
  appState: {}, files: {}, version});
const restoreBody = (version: unknown, expected: unknown): string => JSON.stringify({version, expected_version: expected});
const scene = JSON.stringify({format: 'mesh-scene-v0', version: 0, title: 'T', theme: 'dark', nodes: [{type: 'heading', text: 'Hi'}]});
const open = (body: unknown): string => JSON.stringify(body);

const guards = (route: string, method: string, agentRoute: boolean): Vector[] => [
  {name: `${route}: no credential`, method, path: route, auth: 'none'},
  {name: `${route}: wrong bearer`, method, path: route, auth: 'wrong-bearer'},
  {name: `${route}: forged token`, method, path: route, auth: 'forged-token'},
  {name: `${route}: foreign origin`, method, path: route, auth: agentRoute ? 'agent' : 'owner', origin: 'https://evil.example'},
  {name: `${route}: wrong method`, method: 'PATCH', path: route, auth: agentRoute ? 'agent' : 'owner'},
  ...(agentRoute ? [{name: `${route}: the owner`, method, path: route, auth: 'owner' as const}]
    : [{name: `${route}: a session token`, method, path: route, auth: 'agent' as const}]),
];

const VECTORS: Vector[] = [
  // ---- documents opened and probed
  {name: 'open, owner', method: 'POST', path: '/api/open', auth: 'owner', body: open({target: '{HOME}/notes/a.md'})},
  {name: 'open, owner, watch', method: 'POST', path: '/api/open', auth: 'owner', body: open({target: '{HOME}/notes/a.md', watch: true})},
  {name: 'open, owner, relative to a base', method: 'POST', path: '/api/open', auth: 'owner',
    body: open({target: 'a.md', base: '{HOME}/notes'})},
  {name: 'open, session', method: 'POST', path: '/api/open', auth: 'agent', body: open({target: '{HOME}/notes/a.md', reload: true})},
  {name: 'open, session, html', method: 'POST', path: '/api/open', auth: 'agent', body: open({target: '{HOME}/notes/b.html', watch: true})},
  {name: 'open, session, a directory index', method: 'POST', path: '/api/open', auth: 'agent', body: open({target: '{HOME}/notes'})},
  {name: 'open, no target', method: 'POST', path: '/api/open', auth: 'owner', body: '{}'},
  {name: 'open, a number target', method: 'POST', path: '/api/open', auth: 'owner', body: open({target: 5})},
  {name: 'open, an empty target', method: 'POST', path: '/api/open', auth: 'owner', body: open({target: ''})},
  {name: 'open, a web page', method: 'POST', path: '/api/open', auth: 'owner', body: open({target: 'HTTPS://example.org/'})},
  {name: 'open, a missing file', method: 'POST', path: '/api/open', auth: 'owner', body: open({target: '{HOME}/notes/none.md'})},
  {name: 'open, outside the roots', method: 'POST', path: '/api/open', auth: 'owner', body: open({target: '/etc/passwd'})},
  {name: 'open, not JSON', method: 'POST', path: '/api/open', auth: 'owner', body: 'x'},
  {name: 'open, a list', method: 'POST', path: '/api/open', auth: 'owner', body: '[]'},
  {name: 'open, empty', method: 'POST', path: '/api/open', auth: 'owner', body: ''},
  {name: 'open, over 256 KiB', method: 'POST', path: '/api/open', auth: 'owner', body: Buffer.alloc(256 * 1024 + 1, 0x20)},
  ...guards('/api/open', 'POST', false).filter(v => !v.name.endsWith('a session token')),
  {name: 'stat, owner', method: 'POST', path: '/api/stat', auth: 'owner',
    body: open({targets: ['{HOME}/notes/a.md', '{HOME}/notes/none.md', 'https://x.test/', '{HOME}/notes/a.md', '/etc/passwd']})},
  {name: 'stat, session: only what it opened', method: 'POST', path: '/api/stat', auth: 'agent',
    body: open({targets: ['{HOME}/notes/a.md', '{HOME}/notes/b.html', '{HOME}/notes/c.md']})},
  {name: 'stat, no targets', method: 'POST', path: '/api/stat', auth: 'owner', body: '{}'},
  {name: 'stat, not a list', method: 'POST', path: '/api/stat', auth: 'owner', body: open({targets: 'x'})},
  {name: 'stat, a number', method: 'POST', path: '/api/stat', auth: 'owner', body: open({targets: ['a', 1]})},
  {name: 'stat, 21 targets', method: 'POST', path: '/api/stat', auth: 'owner', body: open({targets: Array.from({length: 21}, (_, i) => `t${i}`)})},
  {name: 'stat, 20 targets', method: 'POST', path: '/api/stat', auth: 'owner', body: open({targets: Array.from({length: 20}, (_, i) => `t${i}`)})},
  {name: 'stat, empty list', method: 'POST', path: '/api/stat', auth: 'owner', body: open({targets: []})},
  {name: 'stat, not JSON', method: 'POST', path: '/api/stat', auth: 'owner', body: 'x'},
  ...guards('/api/stat', 'POST', false).filter(v => !v.name.endsWith('a session token')),
  // ---- whiteboard writes, the session's own
  {name: 'put self', method: 'PUT', path: '/api/board/@self', auth: 'agent', ver: true, body: doc(0, 'a').replace('"version":0', '"version":{VER}')},
  {name: 'put self, stale', method: 'PUT', path: '/api/board/@self', auth: 'agent', body: doc(0)},
  {name: 'put self, not JSON', method: 'PUT', path: '/api/board/@self', auth: 'agent', body: 'nope'},
  {name: 'put self, a list', method: 'PUT', path: '/api/board/@self', auth: 'agent', body: '[]'},
  {name: 'put self, empty body', method: 'PUT', path: '/api/board/@self', auth: 'agent', body: ''},
  {name: 'put self, not a document', method: 'PUT', path: '/api/board/@self', auth: 'agent', body: '{}'},
  {name: 'put self, over 1 MiB', method: 'PUT', path: '/api/board/@self', auth: 'agent', body: Buffer.alloc(1024 * 1024 + 1, 0x20)},
  ...guards('/api/board/@self', 'PUT', true),
  // ---- whiteboard writes, a named one
  {name: 'put agent1', method: 'PUT', path: '/api/board/agent1', auth: 'owner', ver: true, body: doc(0, 'b').replace('"version":0', '"version":{VER}')},
  {name: 'put agent1, stale', method: 'PUT', path: '/api/board/agent1', auth: 'owner', body: doc(0)},
  {name: 'put a bad name', method: 'PUT', path: '/api/board/bad!name', auth: 'owner', body: doc(0)},
  {name: 'put a bad name, no body', method: 'PUT', path: '/api/board/bad!name', auth: 'owner'},
  {name: 'put a long name', method: 'PUT', path: `/api/board/${'n'.repeat(49)}`, auth: 'owner', body: doc(0)},
  {name: 'put a session that is not live', method: 'PUT', path: '/api/board/ghost', auth: 'owner', body: doc(0)},
  {name: 'put a live session without a board', method: 'PUT', path: '/api/board/b1', auth: 'owner', body: doc(0)},
  {name: 'put a session replaced between the lists', method: 'PUT', path: '/api/board/flip', auth: 'owner', body: doc(0)},
  {name: 'put agent1, not JSON', method: 'PUT', path: '/api/board/agent1', auth: 'owner', body: '{'},
  ...guards('/api/board/agent1', 'PUT', false),
  // ---- whiteboard restores
  {name: 'restore self', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', ver: true,
    body: '{"version":1,"expected_version":{VER}}'},
  {name: 'restore self, stale', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: restoreBody(1, 0)},
  {name: 'restore self, no such revision', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', ver: true,
    body: '{"version":9999,"expected_version":{VER}}'},
  {name: 'restore self, a missing key', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: '{"version":1}'},
  {name: 'restore self, an extra key', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent',
    body: '{"version":1,"expected_version":1,"x":1}'},
  {name: 'restore self, a float', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: restoreBody(1.0, 1)},
  {name: 'restore self, a boolean', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: restoreBody(true, 1)},
  {name: 'restore self, negative', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: restoreBody(-1, 1)},
  {name: 'restore self, above 1e9', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: restoreBody(1_000_000_001, 1)},
  {name: 'restore self, a string', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: restoreBody('1', 1)},
  {name: 'restore self, not an object', method: 'POST', path: '/api/board/@self/revision/restore', auth: 'agent', body: '[1]'},
  ...guards('/api/board/@self/revision/restore', 'POST', true),
  {name: 'restore agent1', method: 'POST', path: '/api/board/agent1/revision/restore', auth: 'owner', ver: true,
    body: '{"version":1,"expected_version":{VER}}'},
  {name: 'restore agent1, stale', method: 'POST', path: '/api/board/agent1/revision/restore', auth: 'owner', body: restoreBody(1, 0)},
  {name: 'restore a bad name', method: 'POST', path: '/api/board/bad!name/revision/restore', auth: 'owner', body: restoreBody(1, 1)},
  {name: 'restore a session that is not live', method: 'POST', path: '/api/board/ghost/revision/restore', auth: 'owner', body: restoreBody(1, 1)},
  ...guards('/api/board/agent1/revision/restore', 'POST', false),
  // ---- a named demo opened
  {name: 'open named, no demo', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent',
    body: open({demo_id: '0'.repeat(32)})},
  {name: 'open named, a bad id', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: open({demo_id: 'x'})},
  {name: 'open named, legacy', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: open({demo_id: 'legacy'})},
  {name: 'create a demo', method: 'POST', path: '/api/demo-scene/@self/catalog', auth: 'agent', body: scene},
  {name: 'open named', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: open({demo_id: '{ID}'})},
  {name: 'open named, again', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: open({demo_id: '{ID}'})},
  {name: 'open named, a number', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: open({demo_id: 1})},
  {name: 'open named, another key', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: open({demo_id: '{ID}', x: 1})},
  {name: 'open named, no key', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: '{}'},
  {name: 'open named, not JSON', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: 'x'},
  {name: 'open named, empty', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent', body: ''},
  {name: 'open named, 129 bytes', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent',
    body: Buffer.from(`{"demo_id":"${'a'.repeat(129 - 14)}"}`)},
  {name: 'open named, 128 bytes', method: 'POST', path: '/api/demo-scene/@self/open-named', auth: 'agent',
    body: Buffer.from(`{"demo_id":"${'a'.repeat(128 - 14)}"}`)},
  ...guards('/api/demo-scene/@self/open-named', 'POST', true),
  // a board open is queued for the session, then it asks for a mtime: server.py raises KeyError on the entry
  // that has no target (a 500); the front skips it
  {name: 'queue a board open', method: 'POST', path: '/api/board/@self/open', auth: 'agent'},
];
VECTORS.push({name: 'stat, session, after commands were queued', method: 'POST', path: '/api/stat', auth: 'agent',
  body: open({targets: ['{HOME}/notes/a.md']}), known: {python: 500, front: 200}});

function seedBoard(confDir: string): void {
  const sessions = [{name: 'agent1', created: CREATED}];
  for (const [version, at] of [[0, 1_700_000_200.25], [1, 1_700_000_300]] as const) {
    const request = {version: 1, op: 'replace', name: 'agent1', provenance: 'owner', at, sessions,
      document: {elements: [{id: 'r', type: 'rectangle', version}], appState: {}, files: {}, version}};
    const run = spawnSync(HISTORY, ['--board-store'], {input: JSON.stringify(request) + '\n',
      env: {PATH: '/usr/bin:/bin', MESH_CONF_DIR: confDir}});
    assert.equal(run.status, 0, `seeding the board: ${run.stderr}`);
  }
}

function seedDocs(home: string): void {
  for (const [rel, seconds] of [['notes/a.md', 1_000_000_001.5], ['notes/b.html', 1_000_000_002], ['notes/c.md', 1_000_000_003],
    ['notes/index.html', 1_000_000_004], [BROADCAST_DOC, 1_000_000_005]] as const) {
    const target = path.join(home, rel);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, 'x');
    fs.utimesSync(target, seconds, seconds);
  }
}

type Normal = {status: number; headers: [string, string][]; body: string};
type Reply = {shown: Normal; parsed: Parsed} | {shown: string; parsed?: undefined};

function normalise(response: Parsed, side: Side, sentAt: number, receivedAt: number): Normal {
  let body = response.body.toString('latin1').replaceAll(side.where.scratch, '<scratch>');
  if (side.id) body = body.replaceAll(side.id, '<ID>');
  body = body.replace(/\/view\/v2\.d\.(\d+)\.[0-9a-f]{32}/g, (_capability, expiry: string) => {
    const expiresAt = Number(expiry);
    assert.ok(expiresAt >= sentAt + VIEW_LINK_TTL_SECONDS && expiresAt <= receivedAt + VIEW_LINK_TTL_SECONDS,
      'the document capability expires 12 hours after it is issued');
    return '/view/v2.d.<exp>.<MAC>';
  });
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body};
}

async function send(side: Side, v: Vector, token: string): Promise<Reply> {
  let ver = 0;
  if (v.ver) {
    const got = await exchange(side.where.port, requestOf({name: 'ver', method: 'GET', path: '/api/board/agent1', auth: 'owner'},
      token, side, 0), {quiet: 2000});
    ver = JSON.parse(parseResponse(got.data).body.toString('utf8')).version;
  }
  const sentAt = Math.floor(Date.now() / 1000);
  const {data} = await exchange(side.where.port, requestOf(v, token, side, ver), {quiet: 2000});
  const receivedAt = Math.floor(Date.now() / 1000);
  let parsed: Parsed;
  try {
    parsed = parseResponse(data);
  } catch (error) {
    return {shown: `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`};
  }
  return {shown: normalise(parsed, side, sentAt, receivedAt), parsed};
}

async function startFront(side: Side): Promise<void> {
  let output = '';
  const child = spawn(FRONT_LISTING_WEB, [path.join(REPO, 'static')], {env: side.where.env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  side.front = child;
  side.output = () => output;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (child.exitCode !== null) break;
    if (output.includes('mesh-web on') && await accepts(side.where.port)) return;
    await sleep(25);
  }
  throw new Error(`front_listing_web did not listen:\n${output}`);
}

test('mesh-web answers the board writes and the opens as server.py does', {timeout: 600_000}, async () => {
  const direct = await scratchHome('front-bo-direct-');
  const front = await scratchHome('front-bo-native-');
  let python: ChildProcess | undefined;
  const hosts: Host[] = [];
  let mesh: ChildProcess | undefined;
  try {
    for (const where of [direct, front]) {
      where.env.MESH_MESH_HISTORY_CMD = HISTORY;
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      seedBoard(where.confDir);
      seedDocs(where.home);
      hosts.push(await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock')));
    }
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    fs.writeFileSync(path.join(front.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const sides: [Side, Side] = [{where: direct, host: hosts[0]!, id: ''}, {where: front, host: hosts[1]!, id: ''}];
    await startFront(sides[1]);
    mesh = sides[1].front;

    const failures: string[] = [];
    const statuses = new Map<number, number>();
    let compared = 0;
    for (const v of VECTORS) {
      const expected = await send(sides[0], v, token);
      const actual = await send(sides[1], v, token);
      if (v.name === 'create a demo') {
        for (const [side, r] of [[sides[0], expected], [sides[1], actual]] as const) {
          assert.ok(r.parsed, `${v.name}: response parsed`);
          assert.equal(r.parsed.status, 200, `${v.name}: created`);
          side.id = JSON.parse(r.parsed.body.toString('utf8')).id;
          if (side.id) r.shown.body = r.shown.body.replaceAll(side.id, '<ID>');
        }
      }
      if (v.known) {
        assert.deepEqual([expected.parsed?.status, actual.parsed?.status], [v.known.python, v.known.front], v.name);
        continue;
      }
      compared += 1;
      const code = expected.parsed?.status ?? 0;
      statuses.set(code, (statuses.get(code) ?? 0) + 1);
      try { assert.deepEqual(actual.shown, expected.shown); }
      catch { failures.push(`${v.name}:\n  python ${JSON.stringify(expected.shown).slice(0, 700)}\n  front  ${JSON.stringify(actual.shown).slice(0, 700)}`); }
    }
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ\n${failures.join('\n')}`);
    console.log(`compared ${compared} vectors, 0 differ; statuses ${JSON.stringify([...statuses].sort((a, b) => a[0] - b[0]))}`);
    assert.ok((statuses.get(200) ?? 0) >= 15, 'the successful paths ran, not only the refusals');

    // Open a fresh target just before reading the bounded queue that pages receive.
    for (const side of sides) {
      const opened = await send(side, {name: 'open the broadcast document', method: 'POST', path: '/api/open',
        auth: 'owner', body: open({target: `{HOME}/${BROADCAST_DOC}`})}, token);
      assert.equal(opened.parsed?.status, 200);
      assert.match(JSON.parse(opened.parsed!.body.toString('utf8')).url, /^\/view\//);
    }

    // the pages read the queue and the registry from GET /api/sessions: the same entries on both sides
    const shape = (side: Side, value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, v) =>
      key === 'seq' || key === 'at' ? 0 : typeof v === 'number' && key.endsWith('_until') ? 0 : v)
      .replaceAll(side.where.scratch, '<scratch>'));
    const pages = async (side: Side): Promise<unknown> => {
      const r = await send(side, {name: 'sessions', method: 'GET', path: '/api/sessions', auth: 'owner'}, token);
      assert.equal(r.parsed?.status, 200, 'GET /api/sessions');
      const body = JSON.parse(r.parsed!.body.toString('utf8')) as {
        opens: {kind: string; target?: string}[]; signals: unknown[];
      };
      const target = fs.realpathSync(path.join(side.where.home, BROADCAST_DOC));
      const document = body.opens.find(entry => entry.kind === 'file' && entry.target === target);
      assert.ok(document, 'the newly opened document is broadcast to pages');
      assert.equal(Object.hasOwn(document, 'url'), false, 'the broadcast entry has no signed URL');
      return shape(side, {opens: body.opens, signals: body.signals});
    };
    const [seenPython, seenFront] = [await pages(sides[0]), await pages(sides[1])];
    assert.ok((seenPython as {opens: unknown[]; signals: unknown[]}).opens.length >= 3, 'queued entries are listed');
    assert.ok((seenPython as {signals: unknown[]}).signals.length >= 1, 'a board.updated reference is listed');
    assert.deepEqual(seenFront, seenPython, 'GET /api/sessions: opens and signals');
    // the table the front now writes: the same documents, the same shape
    const table = (side: Side): unknown => JSON.parse(JSON.stringify(shape(side, JSON.parse(
      fs.readFileSync(path.join(side.where.confDir, 'session-opened-documents.json'), 'utf8')))),
    (_key, v) => (typeof v === 'number' && v > 1e6 ? 1 : v));
    assert.deepEqual(table(sides[1]), table(sides[0]), 'session-opened-documents.json');

    // what the writes changed is what the pages read: the board store the front wrote is the one server.py reads
    for (const p of ['/api/board/agent1', '/api/board/agent1/revisions']) {
      const [a, b] = await Promise.all(sides.map(s => send(s, {name: p, method: 'GET', path: p, auth: 'owner'}, token)));
      assert.deepEqual(b!.shown, a!.shown, `${p} reads the same on both`);
    }
  } finally {
    if (mesh && mesh.exitCode === null) {
      const closed = new Promise(resolve => mesh!.on('close', resolve));
      mesh.kill('SIGTERM');
      await closed;
    }
    if (python) await stopServer(python);
    for (const h of hosts) h.server.close();
    removeScratch(direct.scratch);
    removeScratch(front.scratch);
  }
});
