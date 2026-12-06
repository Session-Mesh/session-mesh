// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Groups G2 (whiteboard reads, demo scenes) and G6 (/api/docs) of mesh-web (ocaml/web/g2_routes.ml,
// g6_routes.ml), with a scripted PTY host, a board store seeded with two revisions and a home holding documents.
// Every vector below must get the status, fields and body, byte for byte, recorded in
// tests/fixtures/golden/web-front-g2g6.json, which holds server.py's answers; so must the pipelined requests and
// the requests that follow a refusal on one connection. The master token, the cookie, the session tokens, the demo
// id, the home and the scratch folder are recorded as placeholders, and the length of an answer that holds a path
// is checked against its body instead. The vectors run in order: the demo writes of one vector are what the next
// one reads. The deliberate deviations (the route table's 404 on an escaped slash, ASCII digits only, the scene's
// own key order) are asserted on mesh-web literally. Then demo and board writes in turn, and four concurrent
// writers of one version: exactly one wins. (Writing the same files beside server.py is no longer checked.)
// MESH_WRITE_VECTORS=1 rewrites the file from the server the harness starts (MESH_HARNESS_BACKEND=python records
// server.py's answers while it exists).
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-g2g6.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const HISTORY = process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = 'ab'.repeat(16);
const CREATED = 1_700_000_000.5;
const OTHER = 1_700_000_001;      // an integer creation time: Python compares it equal to the float
// agent1 is the session whose token the agent vectors carry; b1 another live session; flip a session
// whose creation time changes from one list to the next (the second list of a route sees another one)
const LISTING = (flip: number): unknown[] => [
  {name: 'agent1', created: CREATED, meta: {nonce: NONCE}},
  {name: 'b1', created: OTHER},
  {name: 'flip', created: flip},
  {name: 'bad', created: 'x'},
  'not a row',
];

type HostMode = 'ok' | 'error-text' | 'error-number' | 'object' | 'number' | 'down';
type Host = {server: net.Server; ops: string[]; mode: {kind: HostMode; after: number}; flips: number};

const frame = (kind: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

/** A PTY host: one request per connection; `list` answers by its mode once `after` lists were answered. */
async function scriptedHost(socketPath: string): Promise<Host> {
  const host: Host = {server: undefined as unknown as net.Server, ops: [], mode: {kind: 'ok', after: 0}, flips: 0};
  const answer = (socket: net.Socket, raw: Buffer): void => {
    let request: Record<string, unknown> = {};
    try { request = JSON.parse(raw.toString('utf8')); } catch { /* an unknown op */ }
    const op = String(request.op);
    host.ops.push(op);
    const json = (value: unknown): void => { socket.end(frame('C', Buffer.from(JSON.stringify(value)))); };
    if (op !== 'list') return json({error: `unknown op ${op}`});
    const lists = host.ops.filter(o => o === 'list').length;
    const kind = lists > host.mode.after ? host.mode.kind : 'ok';
    host.flips += 1;
    switch (kind) {
      case 'ok': return json(LISTING(1_700_000_100 + host.flips));
      case 'error-text': return json({error: 'host refused'});
      case 'error-number': return json({error: 7});
      case 'object': return json({agent1: {created: CREATED}});
      case 'number': return json(5);
      case 'down': socket.destroy(); return;
    }
  };
  host.server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      if (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1))
        answer(socket, pending.subarray(5, 5 + pending.readUInt32BE(1)));
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  await new Promise<void>(resolve => host.server.listen(socketPath, () => resolve()));
  return host;
}

function sessionToken(master: string, name = 'agent1', mac?: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const signed = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${NONCE}`).digest('hex');
  return `ms1.${name}.${NONCE}.${mac ?? signed}`;
}

type Auth = 'owner' | 'cookie' | 'agent' | 'none' | 'wrong-bearer' | 'forged-cookie' | 'forged-token' | 'dead-token';
type Vector = {name: string; method: string; path: string; auth: Auth; body?: string | Buffer;
  contentType?: string; origin?: string; host?: {kind: HostMode; after: number}; capture?: boolean;
  // a deviation from server.py kept on purpose: mesh-web's status, asserted literally and not recorded
  known?: {python: number; front: number};
  // a deviation kept on purpose: server.py's status and JSON value, in other bytes (the key order)
  knownJson?: true;
  // {CUR}: the single scene's current version on that side, read just before
  current?: true};

function credentials(auth: Auth, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'owner': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'agent': return `Authorization: MeshSession ${sessionToken(token)}\r\n`;
    case 'none': return '';
    case 'wrong-bearer': return 'Authorization: Bearer nope\r\n';
    case 'forged-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    case 'forged-token': return `Authorization: MeshSession ${sessionToken(token, 'agent1', '0'.repeat(64))}\r\n`;
    case 'dead-token': return `Authorization: MeshSession ${sessionToken(token, 'ghost')}\r\n`;
  }
}

function requestOf(v: Vector, token: string, vars: Record<string, string>, keepAlive = false): Buffer {
  const fill = (s: string): string => s.replace(/\{([A-Z]+)\}/g, (all, name: string) => vars[name] ?? all);
  const body = v.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(v.body) ? v.body : Buffer.from(fill(v.body), 'utf8');
  const head = `${v.method} ${fill(v.path)} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth, token)}` +
    (v.origin ? `Origin: ${v.origin}\r\n` : '') +
    (v.contentType ? `Content-Type: ${v.contentType}\r\n` : '') +
    (v.body !== undefined ? `Content-Length: ${body.length}\r\n` : '') + (keepAlive ? '' : 'Connection: close\r\n') + '\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

// ---------------------------------------------------------------------------- the vectors

const scene = (version: number, title = 'T', extra: unknown[] = []): string => JSON.stringify(
  {format: 'mesh-scene-v0', version, title, theme: 'dark', nodes: [{type: 'heading', text: 'Hi'}, ...extra]});
const interactive = (format: 'v1' | 'v2', version: number): string => JSON.stringify({
  format: `mesh-scene-${format}`, version, title: 'I', theme: 'light', initial: 'a',
  states: [{id: 'a', view: {format: `mesh-view-${format}`, nodes: [{type: 'text', text: 'x'}]},
    choices: [{label: 'go', target: 'b'}]},
  {id: 'b', view: {format: `mesh-view-${format}`, nodes: format === 'v2' ? [{type: 'gear', angle: 90}] : []}, choices: []}]});
const restore = (id: string, version: unknown, expected: unknown): string =>
  JSON.stringify({demo_id: id, version, expected_version: expected});
const padded = (text: string, size: number): Buffer => {
  const t = Buffer.from(text, 'utf8');
  return Buffer.concat([t.subarray(0, t.length - 1), Buffer.alloc(size - t.length, ' '), t.subarray(t.length - 1)]);
};

// the labels carry the method: one route is refused for GET and for PUT or POST
const ownerOnly = (route: string, method = 'GET'): Vector[] => [
  {name: `${method} ${route}: no credential`, method, path: route, auth: 'none'},
  {name: `${method} ${route}: wrong bearer`, method, path: route, auth: 'wrong-bearer'},
  {name: `${method} ${route}: forged cookie`, method, path: route, auth: 'forged-cookie'},
  {name: `${method} ${route}: a session token`, method, path: route, auth: 'agent'},
  {name: `${method} ${route}: foreign origin`, method, path: route, auth: 'cookie', origin: 'https://evil.example'},
  {name: `${method} ${route}: wrong method`, method: 'PATCH', path: route, auth: 'owner'},
];
const agentOnly = (route: string, method = 'GET'): Vector[] => [
  {name: `${method} ${route}: no credential`, method, path: route, auth: 'none'},
  {name: `${method} ${route}: forged token`, method, path: route, auth: 'forged-token'},
  {name: `${method} ${route}: token of no live session`, method, path: route, auth: 'dead-token'},
  {name: `${method} ${route}: the owner's bearer`, method, path: route, auth: 'owner'},
  {name: `${method} ${route}: the owner's cookie`, method, path: route, auth: 'cookie'},
  {name: `${method} ${route}: foreign origin`, method, path: route, auth: 'agent', origin: 'https://evil.example'},
  {name: `${method} ${route}: wrong method`, method: 'PATCH', path: route, auth: 'agent'},
];

const C = `created=${CREATED}`;
const VECTORS: Vector[] = [
  // ---- whiteboard, the session's own: the store was seeded with two revisions of agent1's board
  {name: 'board self', method: 'GET', path: '/api/board/@self', auth: 'agent'},
  {name: 'board self HEAD', method: 'HEAD', path: '/api/board/@self', auth: 'agent'},
  {name: 'board self with a query', method: 'GET', path: '/api/board/@self?x=1', auth: 'agent'},
  {name: 'board self revisions', method: 'GET', path: '/api/board/@self/revisions', auth: 'agent'},
  {name: 'board self revisions query', method: 'GET', path: '/api/board/@self/revisions?x', auth: 'agent'},
  {name: 'board self revision 1', method: 'GET', path: '/api/board/@self/revision?version=1', auth: 'agent'},
  {name: 'board self revision 0', method: 'GET', path: '/api/board/@self/revision?version=0', auth: 'agent'},
  {name: 'board self revision 7', method: 'GET', path: '/api/board/@self/revision?version=7', auth: 'agent'},
  {name: 'board self revision abc', method: 'GET', path: '/api/board/@self/revision?version=abc', auth: 'agent'},
  {name: 'board self revision 10 digits', method: 'GET', path: '/api/board/@self/revision?version=1000000000', auth: 'agent'},
  {name: 'board self revision over 1e9', method: 'GET', path: '/api/board/@self/revision?version=999999999', auth: 'agent'},
  {name: 'board self revision empty', method: 'GET', path: '/api/board/@self/revision?version=', auth: 'agent'},
  {name: 'board self revision sign', method: 'GET', path: '/api/board/@self/revision?version=%2B1', auth: 'agent'},
  {name: 'board self revision two keys', method: 'GET', path: '/api/board/@self/revision?version=1&x=1', auth: 'agent'},
  {name: 'board self revision repeated', method: 'GET', path: '/api/board/@self/revision?version=1&version=x', auth: 'agent'},
  {name: 'board self revision none', method: 'GET', path: '/api/board/@self/revision', auth: 'agent'},
  {name: 'board self diff', method: 'GET', path: '/api/board/@self/revision/diff?from_version=0&to_version=1', auth: 'agent'},
  {name: 'board self diff reversed', method: 'GET', path: '/api/board/@self/revision/diff?to_version=0&from_version=1', auth: 'agent'},
  {name: 'board self diff missing', method: 'GET', path: '/api/board/@self/revision/diff?from_version=0', auth: 'agent'},
  {name: 'board self diff bad', method: 'GET', path: '/api/board/@self/revision/diff?from_version=0&to_version=z', auth: 'agent'},
  {name: 'board self latest change', method: 'GET', path: '/api/board/@self/latest-change', auth: 'agent'},
  {name: 'board self latest change query', method: 'GET', path: '/api/board/@self/latest-change?a=b', auth: 'agent'},
  {name: 'board self, host refuses the second list', method: 'GET', path: '/api/board/@self', auth: 'agent',
    host: {kind: 'error-text', after: 2}},
  {name: 'board self, host answers a number second', method: 'GET', path: '/api/board/@self/revisions', auth: 'agent',
    host: {kind: 'number', after: 2}},
  {name: 'board self, host down second', method: 'GET', path: '/api/board/@self/latest-change', auth: 'agent',
    host: {kind: 'down', after: 2}},
  {name: 'board self, host answers an object second', method: 'GET', path: '/api/board/@self', auth: 'agent',
    host: {kind: 'object', after: 2}},
  ...agentOnly('/api/board/@self'),
  ...agentOnly('/api/board/@self/revisions'),
  ...agentOnly('/api/board/@self/revision?version=1'),
  ...agentOnly('/api/board/@self/revision/diff?from_version=0&to_version=1'),
  ...agentOnly('/api/board/@self/latest-change'),
  // ---- whiteboard, a named one
  {name: 'board agent1', method: 'GET', path: '/api/board/agent1', auth: 'owner'},
  {name: 'board agent1 by cookie', method: 'GET', path: '/api/board/agent1', auth: 'cookie'},
  {name: 'board agent1 HEAD', method: 'HEAD', path: '/api/board/agent1', auth: 'owner'},
  {name: 'board b1 (no board yet)', method: 'GET', path: '/api/board/b1', auth: 'owner'},
  {name: 'board of no live session', method: 'GET', path: '/api/board/ghost', auth: 'owner'},
  {name: 'board flip', method: 'GET', path: '/api/board/flip', auth: 'owner'},
  {name: 'board bad name', method: 'GET', path: '/api/board/a.b', auth: 'owner'},
  {name: 'board long name', method: 'GET', path: `/api/board/${'a'.repeat(49)}`, auth: 'owner'},
  // the route table (ocaml/server_auth/route.ml) matches no variable holding an escaped slash: 404 before
  // any handler, where aiohttp matches it and the handler refuses the name or the id
  {name: 'board escaped slash', method: 'GET', path: '/api/board/a%2Fb', auth: 'owner', known: {python: 400, front: 404}},
  {name: 'board escaped name', method: 'GET', path: '/api/board/%61gent1', auth: 'owner'},
  {name: 'board revisions', method: 'GET', path: '/api/board/agent1/revisions', auth: 'owner'},
  {name: 'board revisions query', method: 'GET', path: '/api/board/agent1/revisions?a', auth: 'owner'},
  {name: 'board revisions flip', method: 'GET', path: '/api/board/flip/revisions', auth: 'owner'},
  {name: 'board revision', method: 'GET', path: '/api/board/agent1/revision?version=0', auth: 'owner'},
  {name: 'board revision bad name first', method: 'GET', path: '/api/board/a.b/revision?version=x', auth: 'owner'},
  {name: 'board revision of a dead session', method: 'GET', path: '/api/board/ghost/revision?version=x', auth: 'owner'},
  {name: 'board diff', method: 'GET', path: '/api/board/agent1/revision/diff?from_version=0&to_version=1', auth: 'owner'},
  {name: 'board diff extra', method: 'GET', path: '/api/board/agent1/revision/diff?from_version=0&to_version=1&z=', auth: 'owner'},
  {name: 'board, host refuses', method: 'GET', path: '/api/board/agent1', auth: 'owner', host: {kind: 'error-text', after: 0}},
  {name: 'board, host error not text', method: 'GET', path: '/api/board/agent1', auth: 'owner', host: {kind: 'error-number', after: 0}},
  {name: 'board, host down', method: 'GET', path: '/api/board/agent1', auth: 'owner', host: {kind: 'down', after: 0}},
  {name: 'board, host number', method: 'GET', path: '/api/board/agent1', auth: 'owner', host: {kind: 'number', after: 0}},
  {name: 'board, host object', method: 'GET', path: '/api/board/agent1', auth: 'owner', host: {kind: 'object', after: 0}},
  {name: 'board revision, host down before the version check', method: 'GET', path: '/api/board/agent1/revision?version=x',
    auth: 'owner', host: {kind: 'down', after: 0}},
  ...ownerOnly('/api/board/agent1'),
  ...ownerOnly('/api/board/agent1/revisions'),
  ...ownerOnly('/api/board/agent1/revision?version=0'),
  ...ownerOnly('/api/board/agent1/revision/diff?from_version=0&to_version=1'),
  // ---- demo scene, the session's own
  {name: 'demo self, empty', method: 'GET', path: '/api/demo-scene/@self', auth: 'agent'},
  {name: 'demo self revisions, empty', method: 'GET', path: '/api/demo-scene/@self/revisions', auth: 'agent'},
  {name: 'demo self put', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: scene(0)},
  {name: 'demo self put stale', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: scene(0)},
  {name: 'demo self put ahead', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: scene(9)},
  {name: 'demo self put huge version', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent',
    body: scene(0).replace('"version":0', '"version":123456789012345678901234567890')},
  {name: 'demo self put v1', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: interactive('v1', 1)},
  {name: 'demo self put v2', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: interactive('v2', 2)},
  {name: 'demo self put v0 again', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: scene(3, 'Ünïcode ✓ 😀')},
  // Python keeps the client's key order, the OCaml scene writes its own: the same value, other bytes
  {name: 'demo self put keys in another order', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', knownJson: true,
    body: JSON.stringify({nodes: [{text: 'k', type: 'text'}], theme: 'dark', title: 'K', version: 4, format: 'mesh-scene-v0'})},
  {name: 'demo self, keys in another order', method: 'GET', path: '/api/demo-scene/@self', auth: 'agent', knownJson: true},
  {name: 'demo self put after another order', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: scene(5, 'back')},
  {name: 'demo self put invalid node', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent',
    body: scene(4, 'T', [{type: 'script'}])},
  {name: 'demo self put a list', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: '[]'},
  {name: 'demo self put not JSON', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: '{"format":'},
  {name: 'demo self put empty', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: ''},
  {name: 'demo self put BOM', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: '﻿' + scene(4)},
  {name: 'demo self put not UTF-8', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent',
    body: Buffer.from('{"format":"mesh-scene-v0","version":4,"title":"\xe9","theme":"dark","nodes":[]}', 'latin1')},
  {name: 'demo self put lone surrogate', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent',
    body: scene(4, '\\ud800').replace('\\\\ud800', '\\ud800')},
  {name: 'demo self put 65536 bytes', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: padded(scene(4), 65536)},
  {name: 'demo self put 65537 bytes', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: padded(scene(4), 65537)},
  {name: 'demo self put 1 MiB', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: Buffer.alloc(1 << 20, 'x')},
  {name: 'demo self put title too long', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: scene(4, 'x'.repeat(121))},
  {name: 'demo self', method: 'GET', path: '/api/demo-scene/@self', auth: 'agent'},
  {name: 'demo self HEAD', method: 'HEAD', path: '/api/demo-scene/@self', auth: 'agent'},
  {name: 'demo self revisions', method: 'GET', path: '/api/demo-scene/@self/revisions', auth: 'agent'},
  {name: 'demo self, host refuses second', method: 'GET', path: '/api/demo-scene/@self', auth: 'agent', host: {kind: 'error-text', after: 2}},
  {name: 'demo self, host number third', method: 'GET', path: '/api/demo-scene/@self/revisions', auth: 'agent', host: {kind: 'number', after: 2}},
  // the write is committed, then the list that confirms the session fails
  {name: 'demo self put, host down second', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent', body: scene(0)
    .replace('"version":0', '"version":{CUR}'), current: true, host: {kind: 'down', after: 2}},
  {name: 'demo self after the unconfirmed write', method: 'GET', path: '/api/demo-scene/@self/revisions', auth: 'agent'},
  {name: 'demo catalog, empty', method: 'GET', path: '/api/demo-scene/@self/catalog', auth: 'agent'},
  {name: 'demo create', method: 'POST', path: '/api/demo-scene/@self/catalog', auth: 'agent', body: scene(0, 'Named'), capture: true},
  {name: 'demo create not at zero', method: 'POST', path: '/api/demo-scene/@self/catalog', auth: 'agent', body: scene(1)},
  {name: 'demo create invalid', method: 'POST', path: '/api/demo-scene/@self/catalog', auth: 'agent', body: '{"x":1}'},
  {name: 'demo create not JSON', method: 'POST', path: '/api/demo-scene/@self/catalog', auth: 'agent', body: 'nope'},
  {name: 'demo create oversize', method: 'POST', path: '/api/demo-scene/@self/catalog', auth: 'agent', body: padded(scene(0), 70000)},
  {name: 'demo catalog', method: 'GET', path: '/api/demo-scene/@self/catalog', auth: 'agent'},
  {name: 'demo selected', method: 'GET', path: '/api/demo-scene/@self/selected?demo_id={ID}', auth: 'agent'},
  {name: 'demo selected legacy', method: 'GET', path: '/api/demo-scene/@self/selected?demo_id=legacy', auth: 'agent'},
  {name: 'demo selected unknown', method: 'GET', path: `/api/demo-scene/@self/selected?demo_id=${'f'.repeat(32)}`, auth: 'agent'},
  {name: 'demo selected invalid id', method: 'GET', path: '/api/demo-scene/@self/selected?demo_id=ZZ', auth: 'agent'},
  {name: 'demo selected no id', method: 'GET', path: '/api/demo-scene/@self/selected', auth: 'agent'},
  {name: 'demo selected empty id', method: 'GET', path: '/api/demo-scene/@self/selected?demo_id=', auth: 'agent'},
  {name: 'demo selected put', method: 'PUT', path: '/api/demo-scene/@self/selected?demo_id={ID}', auth: 'agent', body: interactive('v1', 1)},
  {name: 'demo selected put stale', method: 'PUT', path: '/api/demo-scene/@self/selected?demo_id={ID}', auth: 'agent', body: scene(1)},
  {name: 'demo selected put legacy', method: 'PUT', path: '/api/demo-scene/@self/selected?demo_id=legacy', auth: 'agent', body: scene(4)},
  {name: 'demo selected put no id, bad body', method: 'PUT', path: '/api/demo-scene/@self/selected', auth: 'agent', body: 'x'},
  {name: 'demo selected put bad id', method: 'PUT', path: '/api/demo-scene/@self/selected?demo_id=..', auth: 'agent', body: scene(1)},
  {name: 'demo selected revisions', method: 'GET', path: '/api/demo-scene/@self/selected/revisions?demo_id={ID}', auth: 'agent'},
  {name: 'demo selected revisions legacy', method: 'GET', path: '/api/demo-scene/@self/selected/revisions?demo_id=legacy', auth: 'agent'},
  {name: 'demo selected revisions extra key', method: 'GET', path: '/api/demo-scene/@self/selected/revisions?demo_id={ID}&v=1', auth: 'agent'},
  {name: 'demo selected revisions none', method: 'GET', path: '/api/demo-scene/@self/selected/revisions', auth: 'agent'},
  {name: 'demo restore', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: restore('{ID}', 1, 2)},
  {name: 'demo restore stale', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: restore('{ID}', 1, 2)},
  {name: 'demo restore missing revision', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: restore('{ID}', 40, 3)},
  {name: 'demo restore zero', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: restore('{ID}', 0, 3)},
  {name: 'demo restore float', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: restore('{ID}', 1.0, 3)},
  {name: 'demo restore bool', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: restore('{ID}', true, 3)},
  {name: 'demo restore legacy', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: restore('legacy', 1, 5)},
  {name: 'demo restore id not text', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent',
    body: JSON.stringify({demo_id: 1, version: 1, expected_version: 2})},
  {name: 'demo restore extra key', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent',
    body: JSON.stringify({demo_id: 'x', version: 1, expected_version: 2, more: 1})},
  {name: 'demo restore 257 bytes', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent',
    body: padded(restore('{ID}', 1, 3), 257 + 0)},
  {name: 'demo restore not JSON', method: 'POST', path: '/api/demo-scene/@self/selected/restore', auth: 'agent', body: '{'},
  {name: 'demo selected after restore', method: 'GET', path: '/api/demo-scene/@self/selected?demo_id={ID}', auth: 'agent'},
  ...agentOnly('/api/demo-scene/@self'),
  ...agentOnly('/api/demo-scene/@self/revisions'),
  ...agentOnly('/api/demo-scene/@self', 'PUT'),
  ...agentOnly('/api/demo-scene/@self/catalog'),
  ...agentOnly('/api/demo-scene/@self/catalog', 'POST'),
  ...agentOnly('/api/demo-scene/@self/selected?demo_id=legacy'),
  ...agentOnly('/api/demo-scene/@self/selected?demo_id=legacy', 'PUT'),
  ...agentOnly('/api/demo-scene/@self/selected/revisions?demo_id=legacy'),
  ...agentOnly('/api/demo-scene/@self/selected/restore', 'POST'),
  // ---- demo scene, the owner's view of a session
  {name: 'demo owner', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner'},
  {name: 'demo owner HEAD', method: 'HEAD', path: `/api/demo-scene/agent1?${C}`, auth: 'owner'},
  {name: 'demo owner version 1', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=1`, auth: 'owner'},
  {name: 'demo owner version 0', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=0`, auth: 'owner'},
  {name: 'demo owner version -1', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=-1`, auth: 'owner'},
  {name: 'demo owner version 99', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=99`, auth: 'owner'},
  {name: 'demo owner version huge', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=99999999999999999999999`, auth: 'owner'},
  {name: 'demo owner version spaced', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=+%201_0+`, auth: 'owner'},
  {name: 'demo owner version abc', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=abc`, auth: 'owner'},
  {name: 'demo owner version empty', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=`, auth: 'owner'},
  // int() reads any Unicode decimal digit; the front reads ASCII digits only
  {name: 'demo owner version in Arabic-Indic digits', method: 'GET', path: `/api/demo-scene/agent1?${C}&version=%D9%A1`,
    auth: 'owner', known: {python: 200, front: 400}},
  {name: 'demo owner no created', method: 'GET', path: '/api/demo-scene/agent1', auth: 'owner'},
  {name: 'demo owner created nan', method: 'GET', path: '/api/demo-scene/agent1?created=nan', auth: 'owner'},
  {name: 'demo owner created inf', method: 'GET', path: '/api/demo-scene/agent1?created=-Infinity', auth: 'owner'},
  {name: 'demo owner created exponent', method: 'GET', path: '/api/demo-scene/agent1?created=1.7000000005e9', auth: 'owner'},
  {name: 'demo owner created other', method: 'GET', path: '/api/demo-scene/agent1?created=1', auth: 'owner'},
  {name: 'demo owner created int', method: 'GET', path: `/api/demo-scene/b1?created=${OTHER}`, auth: 'owner'},
  {name: 'demo owner created float of int', method: 'GET', path: `/api/demo-scene/b1?created=${OTHER}.0`, auth: 'owner'},
  {name: 'demo owner created text', method: 'GET', path: '/api/demo-scene/agent1?created=x', auth: 'owner'},
  {name: 'demo owner bad name', method: 'GET', path: `/api/demo-scene/a.b?${C}`, auth: 'owner'},
  {name: 'demo owner dead session', method: 'GET', path: `/api/demo-scene/ghost?${C}`, auth: 'owner'},
  {name: 'demo owner flip', method: 'GET', path: '/api/demo-scene/flip?created={FLIP}', auth: 'owner'},
  {name: 'demo owner catalog flip', method: 'GET', path: '/api/demo-scene/flip/catalog?created={FLIP}', auth: 'owner'},
  {name: 'frame flip', method: 'GET', path: '/demo-scene/flip/0?created={FLIP}', auth: 'owner'},
  {name: 'demo owner, host refuses', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner', host: {kind: 'error-text', after: 0}},
  {name: 'demo owner, host refuses second', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner', host: {kind: 'error-text', after: 1}},
  {name: 'demo owner, host error not text', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner', host: {kind: 'error-number', after: 0}},
  {name: 'demo owner, host object', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner', host: {kind: 'object', after: 0}},
  {name: 'demo owner, host number', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner', host: {kind: 'number', after: 0}},
  {name: 'demo owner, host down', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner', host: {kind: 'down', after: 0}},
  {name: 'demo owner catalog', method: 'GET', path: `/api/demo-scene/agent1/catalog?${C}`, auth: 'owner'},
  {name: 'demo owner catalog b1', method: 'GET', path: `/api/demo-scene/b1/catalog?created=${OTHER}`, auth: 'owner'},
  {name: 'demo owner catalog no created', method: 'GET', path: '/api/demo-scene/agent1/catalog', auth: 'owner'},
  {name: 'demo owner catalog stale', method: 'GET', path: '/api/demo-scene/agent1/catalog?created=2', auth: 'owner'},
  {name: 'demo owner selected', method: 'GET', path: `/api/demo-scene/agent1/selected?${C}&demo_id={ID}`, auth: 'owner'},
  {name: 'demo owner selected version 2', method: 'GET', path: `/api/demo-scene/agent1/selected?${C}&demo_id={ID}&version=2`, auth: 'owner'},
  {name: 'demo owner selected version 0', method: 'GET', path: `/api/demo-scene/agent1/selected?${C}&demo_id={ID}&version=0`, auth: 'owner'},
  {name: 'demo owner selected version 50', method: 'GET', path: `/api/demo-scene/agent1/selected?${C}&demo_id={ID}&version=50`, auth: 'owner'},
  {name: 'demo owner selected legacy', method: 'GET', path: `/api/demo-scene/agent1/selected?${C}&demo_id=legacy&version=1`, auth: 'owner'},
  {name: 'demo owner selected no id', method: 'GET', path: `/api/demo-scene/agent1/selected?${C}`, auth: 'owner'},
  {name: 'demo owner selected no created first', method: 'GET', path: '/api/demo-scene/agent1/selected?version=x', auth: 'owner'},
  {name: 'demo owner selected bad version', method: 'GET', path: `/api/demo-scene/agent1/selected?${C}&demo_id=legacy&version=x`, auth: 'owner'},
  {name: 'demo owner revisions', method: 'GET', path: `/api/demo-scene/agent1/selected/revisions?${C}&demo_id={ID}`, auth: 'owner'},
  {name: 'demo owner revisions extra', method: 'GET', path: `/api/demo-scene/agent1/selected/revisions?${C}&demo_id={ID}&x`, auth: 'owner'},
  {name: 'demo owner revisions no id', method: 'GET', path: `/api/demo-scene/agent1/selected/revisions?${C}`, auth: 'owner'},
  {name: 'demo owner revisions bad name', method: 'GET', path: `/api/demo-scene/a.b/selected/revisions?${C}&demo_id=x`, auth: 'owner'},
  {name: 'demo owner restore', method: 'POST', path: `/api/demo-scene/agent1/selected/restore?${C}`, auth: 'owner', body: restore('{ID}', 2, 3)},
  {name: 'demo owner restore by cookie, same origin', method: 'POST', path: `/api/demo-scene/agent1/selected/restore?${C}`,
    auth: 'cookie', origin: 'http://mesh.test', body: restore('{ID}', 1, 4)},
  {name: 'demo owner restore extra query', method: 'POST', path: `/api/demo-scene/agent1/selected/restore?${C}&a`, auth: 'owner', body: '{'},
  {name: 'demo owner restore bad body', method: 'POST', path: `/api/demo-scene/agent1/selected/restore?${C}`, auth: 'owner', body: '[]'},
  {name: 'demo owner restore oversize first', method: 'POST', path: '/api/demo-scene/a.b/selected/restore?created=x', auth: 'owner',
    body: Buffer.alloc(300, ' ')},
  {name: 'demo owner restore bad name', method: 'POST', path: '/api/demo-scene/a.b/selected/restore?created=x', auth: 'owner', body: restore('x', 1, 1)},
  ...ownerOnly(`/api/demo-scene/agent1?${C}`),
  ...ownerOnly(`/api/demo-scene/agent1/catalog?${C}`),
  ...ownerOnly(`/api/demo-scene/agent1/selected?${C}&demo_id=legacy`),
  ...ownerOnly(`/api/demo-scene/agent1/selected/revisions?${C}&demo_id=legacy`),
  ...ownerOnly(`/api/demo-scene/agent1/selected/restore?${C}`, 'POST'),
  // ---- the frames
  {name: 'frame v0', method: 'GET', path: `/demo-scene/agent1/1?${C}`, auth: 'owner'},
  {name: 'frame HEAD', method: 'HEAD', path: `/demo-scene/agent1/1?${C}`, auth: 'owner'},
  {name: 'frame v1', method: 'GET', path: `/demo-scene/agent1/2?${C}`, auth: 'owner'},
  {name: 'frame v2', method: 'GET', path: `/demo-scene/agent1/3?${C}`, auth: 'owner'},
  {name: 'frame unicode', method: 'GET', path: `/demo-scene/agent1/4?${C}`, auth: 'owner'},
  {name: 'frame version 0', method: 'GET', path: `/demo-scene/agent1/0?${C}`, auth: 'owner'},
  {name: 'frame missing version', method: 'GET', path: `/demo-scene/agent1/77?${C}`, auth: 'owner'},
  {name: 'frame negative', method: 'GET', path: `/demo-scene/agent1/-1?${C}`, auth: 'owner'},
  {name: 'frame 2^31', method: 'GET', path: `/demo-scene/agent1/2147483648?${C}`, auth: 'owner'},
  {name: 'frame 2^31-1', method: 'GET', path: `/demo-scene/agent1/2147483647?${C}`, auth: 'owner'},
  {name: 'frame underscore', method: 'GET', path: `/demo-scene/agent1/0_1?${C}`, auth: 'owner'},
  {name: 'frame text', method: 'GET', path: `/demo-scene/agent1/x?${C}`, auth: 'owner'},
  {name: 'frame no created', method: 'GET', path: '/demo-scene/agent1/1', auth: 'owner'},
  {name: 'frame bad name', method: 'GET', path: `/demo-scene/a.b/1?${C}`, auth: 'owner'},
  {name: 'frame stale', method: 'GET', path: '/demo-scene/agent1/1?created=3', auth: 'owner'},
  {name: 'frame named', method: 'GET', path: `/demo-scene/agent1/{ID}/1?${C}`, auth: 'owner'},
  {name: 'frame named v1', method: 'GET', path: `/demo-scene/agent1/{ID}/2?${C}`, auth: 'owner'},
  {name: 'frame named legacy', method: 'GET', path: `/demo-scene/agent1/legacy/2?${C}`, auth: 'owner'},
  {name: 'frame named zero', method: 'GET', path: `/demo-scene/agent1/{ID}/0?${C}`, auth: 'owner'},
  {name: 'frame named bad id', method: 'GET', path: `/demo-scene/agent1/xyz/1?${C}`, auth: 'owner'},
  {name: 'frame named unknown', method: 'GET', path: `/demo-scene/agent1/${'0'.repeat(32)}/1?${C}`, auth: 'owner'},
  {name: 'frame named escaped id', method: 'GET', path: `/demo-scene/agent1/a%2Fb/1?${C}`, auth: 'owner',
    known: {python: 400, front: 404}},
  ...ownerOnly(`/demo-scene/agent1/1?${C}`),
  ...ownerOnly(`/demo-scene/agent1/{ID}/1?${C}`),
  // ---- documents
  {name: 'docs', method: 'GET', path: '/api/docs', auth: 'owner'},
  {name: 'docs by cookie', method: 'GET', path: '/api/docs', auth: 'cookie'},
  {name: 'docs HEAD', method: 'HEAD', path: '/api/docs', auth: 'owner'},
  {name: 'docs with a query and a body', method: 'GET', path: '/api/docs?x=1', auth: 'owner', body: '{}'},
  ...ownerOnly('/api/docs'),
];

// ---------------------------------------------------------------------------- the two sides

/** Two revisions of agent1's board, written by the board store program as server.py writes them. */
function seedBoard(confDir: string): void {
  const doc = (version: number, elements: unknown[]): unknown => ({elements, appState: {}, files: {}, version});
  const sessions = [{name: 'agent1', created: CREATED}];
  for (const [version, elements, at] of [[0, [{id: 'r', type: 'rectangle', version: 1}], 1_700_000_200.25],
    [1, [{id: 'r', type: 'rectangle', version: 2}, {id: 't', type: 'text', text: 'é', version: 1}], 1_700_000_300]] as const) {
    const request = {version: 1, op: 'replace', name: 'agent1', document: doc(version, [...elements]), provenance: 'owner', at, sessions};
    const run = spawnSync(HISTORY, ['--board-store'], {input: JSON.stringify(request) + '\n',
      env: {PATH: '/usr/bin:/bin', MESH_CONF_DIR: confDir}});
    assert.equal(run.status, 0, `seeding the board: ${run.stderr}`);
    assert.match(run.stdout.toString(), /"result"/, run.stdout.toString());
  }
}

/** The same documents under each home, with the same times. */
function seedDocs(home: string): void {
  const file = (rel: string | Buffer, seconds: number): void => {
    const target = Buffer.isBuffer(rel) ? Buffer.concat([Buffer.from(home + '/'), rel]) : path.join(home, rel);
    fs.mkdirSync(path.dirname(target.toString()), {recursive: true});
    fs.writeFileSync(target, 'x');
    fs.utimesSync(target, seconds, seconds);
  };
  file('notes/a.md', 1_000_000_001.5);
  file('notes/b.html', 1_000_000_002);
  file('notes/same1.pdf', 1_000_000_003);
  file('notes/same2.pdf', 1_000_000_003);
  file('notes/x.txt', 1_000_000_004);
  file('notes/1/2/3/deep.md', 1_000_000_005);
  file('notes/1/2/3/4/deeper.md', 1_000_000_006);
  file('notes/.hidden/h.md', 1_000_000_007);
  file('notes/node_modules/n.md', 1_000_000_008);
  file('notes/q "quote" \\ é.md', 1_000_000_009);
  file('dev/p/readme.md', 1_000_000_010);
  file('dev/p/doc.htm', 1_000_000_011);
  file('dev/p/_build/b.html', 1_000_000_012);
  file('dev/p/q/r.pdf', 1_000_000_013);
  file('dev/p/q/s/t.pdf', 1_000_000_014);
  file('dev/.git/x.html', 1_000_000_015);
  file(Buffer.from('notes/raw-\xff.md', 'latin1'), 1_000_000_016);
  fs.mkdirSync(path.join(home, 'elsewhere'), {recursive: true});
  file('elsewhere/linked.md', 1_000_000_017);
  fs.symlinkSync(path.join(home, 'elsewhere'), path.join(home, 'notes', 'link'));
  fs.symlinkSync(path.join(home, 'nowhere.html'), path.join(home, 'notes', 'broken.html'));
  for (let i = 0; i < 45; i += 1) file(`notes/many/m${String(i).padStart(2, '0')}.md`, 1_000_000_100 + i);
}

type Side = {where: Scratch; host: Host; id: string};
type Answer = {status: number; headers: [string, string][]; body: string};

/** Each request in turn on one connection, the next written once the previous response is complete. */
function conversation(port: number, requests: Buffer[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let at = 0;
    let next = 0;
    const socket = net.connect({host: '127.0.0.1', port}, () => { socket.write(requests[next++]!); });
    const timer = setTimeout(() => { socket.destroy(); resolve(data); }, 10_000);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      let parsed: Parsed | undefined;
      try { parsed = parseResponse(data.subarray(at)); } catch { return; }
      at = data.length - parsed.rest.length;
      if (next < requests.length) socket.write(requests[next++]!);
    });
    socket.on('end', () => { clearTimeout(timer); resolve(data); });
    socket.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') { clearTimeout(timer); resolve(data); } else reject(error);
    });
  });
}

/** The answer without its volatile fields. The length of an answer that names the scratch folder (the documents
 * list) changes with that folder's name: it is checked against the body here and recorded as <length>. */
function normalise(response: Parsed, side: Side, v: Vector): Answer {
  const body = response.body.toString('latin1');
  const pathy = v.path.startsWith('/api/docs') || body.includes(side.where.scratch);
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .map(([name, value]): [string, string] => {
      if (name !== 'content-length' || !pathy) return [name, value];
      if (v.method !== 'HEAD') assert.equal(Number(value), response.body.length, `${v.name}: the length of the body`);
      return [name, '<length>'];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body};
}

/** The recorded answers: each one is checked (or, with MESH_WRITE_VECTORS=1, recorded) under its label, with the
 * credentials, the demo id, the home and the scratch folder replaced by placeholders. */
class Recorded {
  private readonly answers: Record<string, unknown> = WRITE ? {} : JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
  private readonly seen = new Set<string>();
  readonly failures: string[] = [];
  private readonly secrets: [string, string][];
  private readonly side: Side;
  constructor(token: string, side: Side) {
    const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
    this.secrets = [[sessionToken(token), '<session token>'], [sessionToken(token, 'ghost'), '<ghost token>'],
      [cookie, '<cookie>'], [token, '<token>'], [side.where.home, '<home>'], [side.where.scratch, '<scratch>']];
    this.side = side;
  }

  hide(answer: unknown): unknown {
    let text = JSON.stringify(answer);
    for (const [real, placeholder] of this.secrets) text = text.replaceAll(real, placeholder);
    if (this.side.id) text = text.replaceAll(this.side.id, '<ID>');
    return JSON.parse(text);
  }

  private label(label: string): void {
    assert.ok(!this.seen.has(label), `two answers under ${label}`);
    this.seen.add(label);
  }

  /** The recorded answer, hidden as [hide] does (undefined while recording). */
  expected(label: string): unknown { return WRITE ? undefined : this.answers[label]; }

  /** Whether [answer] is the recorded one; while recording, it becomes the recorded one. */
  matches(label: string, answer: unknown): boolean {
    return WRITE || isDeepStrictEqual(this.hide(answer), this.answers[label]);
  }

  check(label: string, answer: unknown): void {
    this.label(label);
    const hidden = this.hide(answer);
    if (WRITE) this.answers[label] = hidden;
    else if (!isDeepStrictEqual(hidden, this.answers[label]))
      this.failures.push(`${label}:\n  recorded ${JSON.stringify(this.answers[label]).slice(0, 900)}\n  mesh-web ${JSON.stringify(hidden).slice(0, 900)}`);
  }

  /** A deviation in bytes only: server.py's status and JSON value, recorded, with mesh-web's own bytes. */
  checkJson(label: string, answer: Answer): void {
    if (WRITE) { this.check(label, answer); return; }
    this.label(label);
    const recorded = this.answers[label] as Answer;
    const hidden = this.hide(answer) as Answer;
    assert.equal(hidden.status, recorded.status, label);
    assert.deepEqual(JSON.parse(hidden.body), JSON.parse(recorded.body), `${label}: the same value`);
    assert.notEqual(hidden.body, recorded.body, `${label}: still another key order`);
  }

  finish(): void {
    if (WRITE) fs.writeFileSync(GOLDEN, `${JSON.stringify(this.answers, null, 1)}\n`);
    else assert.deepEqual([...this.seen].sort(), Object.keys(this.answers).sort(), 'the requests are the recorded ones');
    assert.deepEqual(this.failures, [], `${this.failures.length} differ\n${this.failures.join('\n')}`);
  }
}

const varsOf = (side: Side, current = ''): Record<string, string> =>
  ({ID: side.id, CUR: current, FLIP: String(1_700_000_100 + side.host.flips + 1)});

async function send(side: Side, v: Vector, token: string): Promise<{shown: unknown; parsed?: Parsed}> {
  let current = '';
  if (v.current) {
    const {data} = await exchange(side.where.port, requestOf({name: 'current', method: 'GET', path: '/api/demo-scene/@self',
      auth: 'agent'}, token, varsOf(side)), {quiet: 3000});
    current = String(JSON.parse(parseResponse(data).body.toString('utf8')).version);
  }
  side.host.mode = v.host ?? {kind: 'ok', after: 0};
  side.host.ops.length = 0;
  const {data} = await exchange(side.where.port, requestOf(v, token, varsOf(side, current)), {quiet: 3000});
  side.host.mode = {kind: 'ok', after: 0};
  try {
    const parsed = parseResponse(data, v.method === 'HEAD');
    return {shown: normalise(parsed, side, v), parsed};
  } catch (error) {
    return {shown: `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`};
  }
}

/** The answers to [vectors] on one connection, in order. */
function answersOf(data: Buffer, side: Side, vectors: Vector[]): unknown[] {
  const out: unknown[] = [];
  let rest = data;
  try {
    while (rest.length > 0) {
      const r = parseResponse(rest);
      out.push(normalise(r, side, vectors[out.length] ?? vectors[vectors.length - 1]!));
      rest = r.rest;
    }
  } catch (error) { out.push(`unparsed (${(error as Error).message})`); }
  return out;
}

test('mesh-web answers the G2 and G6 routes as recorded', {timeout: 600_000}, async t => {
  const where = await scratchHome('front-g2-');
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
    const generation = path.join(where.confDir, 'cookie-generation');
    if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});

    const side: Side = {where, host, id: ''};
    const recorded = new Recorded(token, side);
    const statuses = new Map<number, number>();
    // a read whose answer depends on the number of PTY host lists (a host failing from the n-th one, a session
    // that changes from one list to the next) is sent again when a list of the server's own came in between:
    // while recording, until two answers in a row agree; when checking, until it is the recorded one
    const countsLists = (v: Vector): boolean => (v.host !== undefined || v.path.includes('{FLIP}'))
      && (v.method === 'GET' || v.method === 'HEAD');
    let resent = 0;
    for (const v of VECTORS) {
      let answer = await send(side, v, token);
      if (v.capture && answer.parsed?.status === 200) {
        side.id = JSON.parse(answer.parsed.body.toString('utf8')).id;
        answer.shown = normalise(answer.parsed, side, v);
      }
      if (v.capture) assert.ok(side.id, `${v.name}: a demo id`);
      for (let attempt = 0; countsLists(v) && attempt < 5; attempt += 1) {
        if (WRITE) {
          const again = await send(side, v, token);
          if (isDeepStrictEqual(again.shown, answer.shown)) break;
          answer = again;
        } else {
          if (recorded.matches(v.name, answer.shown)) break;
          answer = await send(side, v, token);
        }
        resent += 1;
      }
      if (v.known) {
        // server.py answers python's status here; mesh-web's own is asserted
        if (!WRITE) assert.equal(answer.parsed?.status, v.known.front, v.name);
        continue;
      }
      if (v.knownJson) { recorded.checkJson(v.name, answer.shown as Answer); continue; }
      const code = answer.parsed?.status ?? 0;
      statuses.set(code, (statuses.get(code) ?? 0) + 1);
      recorded.check(v.name, answer.shown);
    }
    assert.deepEqual(recorded.failures, [], `${recorded.failures.length} differ\n${recorded.failures.join('\n')}`);
    console.log(`${VECTORS.length} vectors (${resent} sent again); statuses ${JSON.stringify([...statuses].sort((a, b) => a[0] - b[0]))}`);
    // the successful paths ran, not only the refusals
    assert.ok((statuses.get(200) ?? 0) >= 60, 'at least 60 answers of 200');

    // several requests on one connection, pipelined: each answered in order
    const byName = (name: string): Vector => VECTORS.find(v => v.name === name)!;
    const pipelined = ['board self', 'demo owner', 'demo self put not JSON', 'docs', 'frame v0', 'demo selected']
      .map(byName);
    {
      const requests = pipelined.map((v, i) => requestOf(v, token, varsOf(side), i < pipelined.length - 1));
      const {data} = await exchange(where.port, Buffer.concat(requests), {quiet: 3000});
      const answers = answersOf(data, side, pipelined);
      assert.equal(answers.length, pipelined.length, 'every request answered');
      recorded.check('pipelined', answers);
    }

    // one request after the other on one connection, where a reply leaves the body unread or refuses it
    const sequences: [string, Vector[]][] = [
      ['a refusal before the body', [
        {name: 'no id', method: 'PUT', path: '/api/demo-scene/@self/selected', auth: 'agent', body: scene(1)},
        {name: 'bad query', method: 'POST', path: `/api/demo-scene/agent1/selected/restore?${C}&x`, auth: 'owner', body: restore('{ID}', 1, 2)},
        byName('demo owner')]],
      ['after a 413', [byName('demo self put 65537 bytes'), byName('demo selected')]],
      ['after a 413 of a restore', [byName('demo restore 257 bytes'), byName('board agent1')]],
      ['after an early refusal of a large body', [
        {name: 'large', method: 'PUT', path: '/api/demo-scene/@self/selected', auth: 'agent', body: padded(scene(1), 60000)},
        byName('docs')]],
    ];
    for (const [name, vectors] of sequences) {
      const data = await conversation(where.port, vectors.map((v, i) => requestOf(v, token, varsOf(side), i < vectors.length - 1)));
      recorded.check(`sequence: ${name}`, answersOf(data, side, vectors));
    }
    recorded.finish();

    await t.test('demo and board writes in turn, and one winner among concurrent writers', async () => {
      const status = async (v: Vector): Promise<number> => (await send(side, v, token)).parsed?.status ?? 0;
      const current = async (): Promise<number> => {
        const r = await send(side, {name: 'current', method: 'GET', path: '/api/demo-scene/@self', auth: 'agent'}, token);
        return JSON.parse(r.parsed!.body.toString('utf8')).version;
      };
      for (let round = 0; round < 6; round += 1) {
        const seen = await current();
        assert.equal(await status({name: 'put', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent',
          body: scene(seen, `round ${round}`)}), 200, `round ${round}: the write from the version read`);
        assert.equal(await current(), seen + 1, `round ${round}: the write is read back`);
        assert.equal(await status({name: 'named', method: 'PUT', path: '/api/demo-scene/@self/selected?demo_id={ID}',
          auth: 'agent', body: scene(0)}), 409, `round ${round}: a stale named write conflicts`);
        const board = await send(side, {name: 'board', method: 'GET', path: '/api/board/agent1', auth: 'owner'}, token);
        const version = JSON.parse(board.parsed!.body.toString('utf8')).version;
        assert.equal(await status({name: 'board put', method: 'PUT', path: '/api/board/agent1', auth: 'owner',
          contentType: 'application/json', body: JSON.stringify({elements: [{id: `e${round}`, type: 'rectangle', version: 1}],
            appState: {}, files: {}, version})}), 200, `round ${round}: the board write`);
      }
      // a scene written in the client's key order is read back, and written over
      const seen = await current();
      assert.equal(await status({name: 'reordered', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent',
        body: JSON.stringify({version: seen, nodes: [{text: 'o', type: 'text'}], format: 'mesh-scene-v0', theme: 'light', title: 'O'})}), 200);
      const read = await send(side, {name: 'read', method: 'GET', path: `/api/demo-scene/agent1?${C}`, auth: 'owner'}, token);
      assert.equal(read.parsed?.status, 200);
      assert.match(read.parsed!.body.toString('utf8'), /"title": ?"O"/, 'the scene is read back');
      assert.equal(await status({name: 'over', method: 'PUT', path: '/api/demo-scene/@self', auth: 'agent',
        body: scene(seen + 1, 'over')}), 200, 'written over');
      assert.equal(await current(), seen + 2);
      // concurrent writers from the same version: exactly one wins
      const from = await current();
      const put = (): Promise<number> => status({name: 'race', method: 'PUT', path: '/api/demo-scene/@self',
        auth: 'agent', body: scene(from, 'race')});
      const results = await Promise.all([put(), put(), put(), put()]);
      assert.deepEqual(results.filter(s => s === 200).length, 1, `one writer wins: ${results}`);
      assert.deepEqual(results.filter(s => s === 409).length, 3, `the others conflict: ${results}`);
      assert.equal(await current(), from + 1);
    });
  } finally {
    if (started) await stopServer(started.child);
    host?.server.close();
    removeScratch(where.scratch);
  }
});
