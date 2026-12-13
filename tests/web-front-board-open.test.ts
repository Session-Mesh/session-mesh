// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The routes that write to the queue and the registry the listing serves, answered by mesh-web on its state hub
// (ocaml/web/g2_routes.ml write_routes, g3_routes.ml opens_routes): PUT /api/board/@self and /api/board/{name}, the two
// board revision/restore routes, POST /api/demo-scene/@self/open-named, POST /api/open and POST /api/stat. Every
// vector, run in order, must get the status, fields and body recorded in tests/fixtures/golden/web-front-board-open.json,
// server.py's answers byte for byte (the home and scratch directories, the demo id and the capability MACs as placeholders), and
// so must the queue and registry the pages read afterwards, the table of session-opened documents and the board
// store. The server has a scripted PTY host, seeded stores and a home with documents. MESH_WRITE_VECTORS=1 rewrites
// the file from the server the harness starts.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, REPO, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-board-open.json');
// lengths in the answers (Content-Length) count the scratch folder's path: it is made under /tmp, as when the
// answers were recorded
process.env.TMPDIR = '/tmp';
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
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

type Side = {where: Scratch; host: Host; id: string};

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
  let body = response.body.toString('latin1').replaceAll(side.where.home, '<home>').replaceAll(side.where.scratch, '<scratch>');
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
  // scratchHome permits the complete sessions listing to wait 60 seconds before its first byte.
  const first = v.method === 'GET' && v.path === '/api/sessions' ? 65_000 : 2000;
  const {data} = await exchange(side.where.port, requestOf(v, token, side, ver), {quiet: 2000, first});
  const receivedAt = Math.floor(Date.now() / 1000);
  let parsed: Parsed;
  try {
    parsed = parseResponse(data);
  } catch (error) {
    return {shown: `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`};
  }
  return {shown: normalise(parsed, side, sentAt, receivedAt), parsed};
}

test('mesh-web answers the board writes and the opens as recorded', {timeout: 600_000}, async () => {
  const where = await scratchHome('front-bo-');
  let started: Awaited<ReturnType<typeof runServer>> | undefined;
  let host: Host | undefined;
  try {
    where.env.MESH_MESH_HISTORY_CMD = HISTORY;
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    seedBoard(where.confDir);
    seedDocs(where.home);
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    started = await runServer(where);
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const side: Side = {where, host, id: ''};
    const observed: Record<string, unknown> = {};
    const statuses = new Map<number, number>();
    for (const v of VECTORS) {
      const reply = await send(side, v, token);
      if (v.name === 'create a demo') {
        assert.ok(reply.parsed, `${v.name}: response parsed`);
        assert.equal(reply.parsed.status, 200, `${v.name}: created`);
        side.id = JSON.parse(reply.parsed.body.toString('utf8')).id;
        if (side.id) reply.shown.body = reply.shown.body.replaceAll(side.id, '<ID>');
      }
      if (v.known) {
        // server.py raises KeyError on a board open that has no target (a 500); mesh-web skips that entry
        if (!WRITE) assert.equal(reply.parsed?.status, v.known.front, v.name);
        continue;
      }
      const code = reply.parsed?.status ?? 0;
      statuses.set(code, (statuses.get(code) ?? 0) + 1);
      observed[v.name] = reply.shown;
    }
    assert.ok((statuses.get(200) ?? 0) >= 15, 'the successful paths ran, not only the refusals');

    // Open a fresh target just before reading the bounded queue that pages receive.
    const opened = await send(side, {name: 'open the broadcast document', method: 'POST', path: '/api/open',
      auth: 'owner', body: open({target: `{HOME}/${BROADCAST_DOC}`})}, token);
    assert.equal(opened.parsed?.status, 200);
    assert.match(JSON.parse(opened.parsed!.body.toString('utf8')).url, /^\/view\//);

    // the pages read the queue and the registry from GET /api/sessions
    const shape = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, v) =>
      key === 'seq' || key === 'at' ? 0 : typeof v === 'number' && key.endsWith('_until') ? 0 : v)
      .replaceAll(where.home, '<home>').replaceAll(where.scratch, '<scratch>'));
    const r = await send(side, {name: 'sessions', method: 'GET', path: '/api/sessions', auth: 'owner'}, token);
    assert.equal(r.parsed?.status, 200, typeof r.shown === 'string' ? `GET /api/sessions: ${r.shown}` : 'GET /api/sessions');
    const body = JSON.parse(r.parsed!.body.toString('utf8')) as {opens: {kind: string; target?: string}[]; signals: unknown[]};
    const target = fs.realpathSync(path.join(where.home, BROADCAST_DOC));
    const document = body.opens.find(entry => entry.kind === 'file' && entry.target === target);
    assert.ok(document, 'the newly opened document is broadcast to pages');
    assert.equal(Object.hasOwn(document, 'url'), false, 'the broadcast entry has no signed URL');
    assert.ok(body.opens.length >= 3, 'queued entries are listed');
    assert.ok(body.signals.length >= 1, 'a board.updated reference is listed');
    observed['GET /api/sessions: opens and signals'] = shape({opens: body.opens, signals: body.signals});
    // the table of session-opened documents: the same documents, the same shape
    observed['session-opened-documents.json'] = JSON.parse(JSON.stringify(shape(JSON.parse(
      fs.readFileSync(path.join(where.confDir, 'session-opened-documents.json'), 'utf8')))),
    (_key, v) => (typeof v === 'number' && v > 1e6 ? 1 : v));
    // what the writes changed is what the pages read
    for (const p of ['/api/board/agent1', '/api/board/agent1/revisions'])
      observed[`afterwards: GET ${p}`] = (await send(side, {name: p, method: 'GET', path: p, auth: 'owner'}, token)).shown;

    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(label => !isDeepStrictEqual(observed[label], recorded[label]))
      .map(label => `${label}:\n  recorded ${JSON.stringify(recorded[label]).slice(0, 700)}\n  mesh-web ${JSON.stringify(observed[label]).slice(0, 700)}`);
    assert.deepEqual(failures, [], `${failures.length} of ${Object.keys(recorded).length} differ\n${failures.join('\n')}`);
  } finally {
    if (started) await stopServer(started.child);
    host?.server.close();
    removeScratch(where.scratch);
  }
});
