// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/event answered on mesh-web's state hub (ocaml/front_state, ocaml/web/state_routes.ml), with
// scripted PTY hosts: the requests go in a fixed order, so the event state (token buckets, deduplication,
// ordering) goes through the same sequence on every run. Every answer must equal, byte for byte but for the
// headers a server writes for itself (date, server, connection), the one recorded in
// tests/fixtures/golden/web-front-state.json, which holds server.py's answers. MESH_WRITE_VECTORS=1 rewrites the
// file from the server the harness starts.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {Side} from './web-front-sides-lib.ts';
import {prepareStart} from './helpers/harness-backend.ts';
import {GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, runServer, scratchHome, stopServer} from './mesh-server-lib.ts';
import {exchange, parseResponse, type Parsed} from './web-front-lib.ts';

const GOLDEN = path.join(GOLDEN_DIR, 'web-front-state.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';

const nonce = (c: string): string => c.repeat(32);
const item = (name: string, created: number, meta: Record<string, unknown>, pid = 4242): Record<string, unknown> =>
  ({name, pid, cwd: '/tmp', created, activity: created + 1, attached: 0, meta});
const LISTING = [
  item('agent1', 1_700_000_000.5, {nonce: nonce('a'), agent: 'claude'}),
  item('agent2', 1_700_000_001, {nonce: nonce('b'), agent: 'shell', known_agent: 'codex'}),
  item('shell1', 1_700_000_002.25, {nonce: nonce('c'), agent: 'shell'}),
  item('pi1', 1_700_000_003, {nonce: nonce('d'), agent: 'pi'}),
  item('gem1', 1_700_000_004, {nonce: nonce('e'), agent: 'gemini'}),
  item('agy1', 1_700_000_005, {nonce: nonce('f'), known_agent: 'agy'}),
  item('burst1', 1_700_000_006, {nonce: nonce('9'), agent: 'claude'}),
  item('burst2', 1_700_000_007, {nonce: nonce('8'), agent: 'claude'}),
  item('mix1', 1_700_000_008, {nonce: nonce('7'), agent: 'opencode'}),
  item('shell2', 1_700_000_009, {nonce: nonce('6'), agent: 'shell'}),
];
const NONCES: Record<string, string> = Object.fromEntries(LISTING.map(i => [i.name, (i.meta as {nonce: string}).nonce]));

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
    case 'dead-session': return `Authorization: MeshSession ${sessionToken(token, 'gone1', nonce('c'))}\r\n`;
    case 'other-nonce': return `Authorization: MeshSession ${sessionToken(token, 'agent1', nonce('0'))}\r\n`;
    case 'forged-session': return `Authorization: MeshSession ms1.agent1.${nonce('a')}.${'0'.repeat(64)}\r\n`;
    case 'session-and-cookie':
      return `Authorization: MeshSession ${sessionToken(token, 'agent1', nonce('a'))}\r\nCookie: mesh_auth=${cookie}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

type Step = {name: string; auth: string; body?: string | Buffer; path?: string; method?: string; contentType?: string; host?: string};

function requestOf(step: Step, token: string, keepAlive = false): Buffer {
  const body = step.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(step.body) ? step.body : Buffer.from(step.body, 'utf8');
  const head = `${step.method ?? 'POST'} ${step.path ?? '/api/event'} HTTP/1.1\r\nHost: ${HOST}\r\n` +
    credentials(step.auth, token) + `Content-Type: ${step.contentType ?? 'application/json'}\r\n` +
    `Content-Length: ${body.length}\r\n` + (keepAlive ? '' : 'Connection: close\r\n') + '\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

const frame = (kind: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

type Host = {server: net.Server; mode: {value: string}; ops: string[]; lists: {count: number}};

/** The PTY host both servers use. `mode` scripts the list replies after the first of a request (the
 * authentication's own read, which must still find the token's session): the event route's read. */
async function scriptedHost(socketPath: string): Promise<Host> {
  const mode = {value: 'normal'};
  const ops: string[] = [];
  const lists = {count: 0};
  const deformed = (): unknown => {
    switch (mode.value) {
      case 'refused': return {error: 'list refused'};
      case 'refused-not-text': return {error: 3};
      case 'dict': return {a: 1};
      case 'empty-text': return '';
      case 'text': return 'ab';
      case 'number': return 5;
      case 'non-object-before': return ['x', ...LISTING];
      case 'non-object-after': return [...LISTING, 'x'];
      case 'meta-list': return LISTING.map(i => i.name === 'agent1' ? {...i, meta: ['claude']} : i);
      case 'meta-zero': return LISTING.map(i => i.name === 'agent1' ? {...i, meta: 0} : i);
      case 'meta-empty-list': return LISTING.map(i => i.name === 'agent1' ? {...i, meta: []} : i);
      case 'known-empty': return LISTING.map(i => i.name === 'agent1' ? {...i, meta: {known_agent: '', agent: 'claude'}} : i);
      case 'known-zero': return LISTING.map(i => i.name === 'agent1' ? {...i, meta: {known_agent: 0, agent: 'claude'}} : i);
      case 'agent-number': return LISTING.map(i => i.name === 'agent1' ? {...i, meta: {agent: 7}} : i);
      case 'no-match': return LISTING.filter(i => i.name !== 'agent1');
      case 'pid-text': return LISTING.map(i => i.name === 'pi1' ? {...i, pid: '4242'} : i);
      default: return LISTING;
    }
  };
  const answer = (socket: net.Socket, raw: Buffer): void => {
    let request: Record<string, unknown> = {};
    try { request = JSON.parse(raw.toString('utf8')); } catch { /* an unknown op */ }
    const json = (value: unknown): void => { socket.end(frame('C', Buffer.from(JSON.stringify(value)))); };
    ops.push(String(request.op));
    if (request.op === 'list') {
      lists.count += 1;
      if (mode.value === 'down' && lists.count >= 2) { socket.destroy(); return; }
      return json(lists.count >= 2 ? deformed() : LISTING);
    }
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
  return {server, mode, ops, lists};
}

type Normal = {status: number; headers: [string, string][]; body: string};
const normalise = (response: Parsed): Normal => ({
  status: response.status,
  headers: response.headers.filter(([name]) => !VOLATILE.has(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  body: response.body.toString('utf8'),
});

function responses(data: Buffer): Normal[] {
  const out: Normal[] = [];
  let rest = data;
  while (rest.length > 0) { const p = parseResponse(rest); out.push(normalise(p)); rest = p.rest; }
  return out;
}

test('the hub answers POST /api/event as recorded', {timeout: 600_000}, async t => {
  const where = await scratchHome('front-state-');
  let server: ChildProcess | undefined;
  let host: Host | undefined;
  let isolated: Side | undefined;
  let scripted: Host | undefined;
  try {
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    const started = await runServer(where);
    server = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const generation = path.join(where.confDir, 'cookie-generation');
    if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});

    const now = (): number => Date.now() / 1000;
    const ev = (fields: Record<string, unknown>): string => JSON.stringify({v: 0, ...fields});
    const big = 'x'.repeat(250);
    const C = {source: 'claude'};
    const steps: (() => Step)[] = [
      // authentication: the agent class alone, judged as before
      () => ({name: 'no credential', auth: 'none', body: ev({type: 'working'})}),
      () => ({name: 'master bearer', auth: 'bearer', body: ev({type: 'working'})}),
      () => ({name: 'owner cookie', auth: 'cookie', body: ev({type: 'working'})}),
      () => ({name: 'dead session', auth: 'dead-session', body: ev({type: 'working'})}),
      () => ({name: 'other nonce', auth: 'other-nonce', body: ev({type: 'working'})}),
      () => ({name: 'forged token', auth: 'forged-session', body: ev({type: 'working'})}),
      () => ({name: 'session and cookie', auth: 'session-and-cookie', body: ev({type: 'working'})}),
      () => ({name: 'GET', auth: 'agent1', method: 'GET'}),
      // the envelope
      () => ({name: 'empty body', auth: 'shell1', body: ''}),
      () => ({name: 'not json', auth: 'shell1', body: '{"v":'}),
      () => ({name: 'array', auth: 'shell1', body: '[1]'}),
      () => ({name: 'NaN', auth: 'shell1', body: '{"type":"working","x":NaN}'}),
      () => ({name: 'NaN in detail', auth: 'shell1', body: '{"type":"working","detail":{"a":NaN}}'}),
      () => ({name: 'Infinity date', auth: 'shell1', body: '{"type":"working","at":Infinity}'}),
      () => ({name: 'bad utf-8', auth: 'shell1', body: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])}),
      () => ({name: 'unknown field', auth: 'shell1', body: ev({type: 'working', extra: 1})}),
      () => ({name: 'version 1', auth: 'shell1', body: JSON.stringify({v: 1, type: 'working'})}),
      () => ({name: 'version 0.0', auth: 'shell1', body: '{"v":0.0,"type":"done","id":"v00"}'}),
      () => ({name: 'version false', auth: 'shell1', body: '{"v":false,"type":"working"}'}),
      () => ({name: 'version string', auth: 'shell1', body: '{"v":"0","type":"working"}'}),
      () => ({name: 'no type', auth: 'shell1', body: ev({})}),
      () => ({name: 'bad type', auth: 'shell1', body: ev({type: 'sleeping'})}),
      () => ({name: 'date string', auth: 'shell1', body: ev({type: 'working', at: '1'})}),
      () => ({name: 'date too old', auth: 'shell1', body: ev({type: 'working', at: now() - 90_000})}),
      () => ({name: 'date future', auth: 'shell1', body: ev({type: 'working', at: now() + 600})}),
      () => ({name: 'date bool', auth: 'shell1', body: ev({type: 'working', at: true})}),
      () => ({name: 'id invalid', auth: 'shell1', body: ev({type: 'working', id: 'a b'})}),
      () => ({name: 'id too long', auth: 'shell1', body: ev({type: 'working', id: 'a'.repeat(65)})}),
      () => ({name: 'id number', auth: 'shell1', body: ev({type: 'working', id: 5})}),
      () => ({name: 'detail list', auth: 'shell1', body: ev({type: 'working', detail: []})}),
      () => ({name: 'detail key', auth: 'shell1', body: ev({type: 'working', detail: {Bad: 1}})}),
      () => ({name: 'detail nested', auth: 'shell1', body: ev({type: 'working', detail: {a: {b: 1}}})}),
      () => ({name: 'detail nine', auth: 'shell1', body: ev({type: 'working', detail: Object.fromEntries('abcdefghi'.split('').map(k => [k, 1]))})}),
      () => ({name: 'detail value long', auth: 'shell1', body: ev({type: 'working', detail: {a: 'y'.repeat(257)}})}),
      () => ({name: 'detail too large', auth: 'shell1', body: ev({type: 'working', detail: Object.fromEntries('abcdefgh'.split('').map(k => [k, big]))})}),
      () => ({name: 'body too large', auth: 'shell1', body: ev({type: 'working', pad: 'z'.repeat(8200)})}),
      () => ({name: 'body at the bound', auth: 'shell1', body: '{"type":"working"}'.padEnd(8192, ' ')}),
      () => ({name: 'text/plain', auth: 'shell1', contentType: 'text/plain', body: ev({type: 'working', id: 'tp'})}),
      // ordering, duplicates, stale
      () => ({name: 'agent1 working e1', auth: 'agent1', body: ev({type: 'working', id: 'e1', detail: C})}),
      () => ({name: 'agent1 duplicate e1', auth: 'agent1', body: ev({type: 'working', id: 'e1', detail: C})}),
      () => ({name: 'agent1 no source', auth: 'agent1', body: ev({type: 'working', id: 'e0'})}),
      () => ({name: 'agent1 done e2', auth: 'agent1', body: ev({type: 'done', id: 'e2', detail: {...C, session: '11111111-2222-4333-8444-555555555555', hook: 'Stop'}})}),
      () => ({name: 'agent1 older e3', auth: 'agent1', body: ev({type: 'working', id: 'e3', at: now() - 100, detail: C})}),
      () => ({name: 'agent1 working after done', auth: 'agent1', body: ev({type: 'working', detail: {source: 'claude'}})}),
      () => ({name: 'agent1 waiting question', auth: 'agent1', body: ev({type: 'waiting_question', id: 'e4', detail: C})}),
      () => ({name: 'agent1 error', auth: 'agent1', body: ev({type: 'error', id: 'e5', detail: {...C, message: 'x', ok: false, n: 1.5, z: null}})}),
      // foreign events
      () => ({name: 'agent2 foreign source', auth: 'agent2', body: ev({type: 'working', detail: {source: 'claude'}})}),
      () => ({name: 'agent2 own source', auth: 'agent2', body: ev({type: 'working', detail: {source: 'codex'}})}),
      () => ({name: 'agent2 foreign conversation', auth: 'agent2', body: ev({type: 'done', detail: {source: 'codex', session: 'not-a-uuid'}})}),
      // The envelope cases can spend all 30 tokens for shell1 before the bucket refills.
      () => ({name: 'fresh shell, pi source', auth: 'shell2', body: ev({type: 'working', detail: {source: 'pi', pid: 1}})}),
      () => ({name: 'pi1 pi source, no process', auth: 'pi1', body: ev({type: 'working', detail: {source: 'pi', pid: 999999}})}),
      () => ({name: 'pi1 pi source, pid text', auth: 'pi1', body: ev({type: 'working', detail: {source: 'pi', pid: '5'}})}),
      () => ({name: 'pi1 no source', auth: 'pi1', body: ev({type: 'working', id: 'p1'})}),
      () => ({name: 'gem1 session claim', auth: 'gem1', body: ev({type: 'done', detail: {source: 'gemini', session: 'abc'}})}),
      () => ({name: 'agy1 known agent', auth: 'agy1', body: ev({type: 'working', detail: {source: 'agy', session: 'x'}})}),
      () => ({name: 'mix1 opencode', auth: 'mix1', body: ev({type: 'working', id: 'm1', detail: {source: 'opencode', session: 'ses_abc'}})}),
      () => ({name: 'mix1 opencode done', auth: 'mix1', body: ev({type: 'done', id: 'm2', detail: {source: 'opencode'}})}),
      () => ({name: 'mix1 opencode repeat m1', auth: 'mix1', body: ev({type: 'working', id: 'm1', detail: {source: 'opencode'}})}),
      () => ({name: 'mix1 opencode after done', auth: 'mix1', body: ev({type: 'waiting_permission', id: 'm3', detail: {source: 'opencode', session: 'ses_abd'}})}),
      () => ({name: 'agent1 done again', auth: 'agent1', body: ev({type: 'done', id: 'e6', detail: C})}),
      () => ({name: 'agent1 stale done', auth: 'agent1', body: ev({type: 'done', id: 'e7', at: now() - 200, detail: C})}),
    ];

    // The event route's own read of the host's list, deformed (the authentication's read is not).
    const hostSteps: (() => Step)[] = ['refused', 'refused-not-text', 'down', 'dict', 'empty-text', 'text', 'number',
      'non-object-before', 'non-object-after', 'meta-list', 'meta-zero', 'meta-empty-list', 'known-empty',
      'known-zero', 'agent-number', 'no-match'].map(mode => () =>
      ({name: `host ${mode}`, auth: 'agent1', host: mode, body: ev({type: 'working', id: `h-${mode}`, detail: C})}));
    hostSteps.push(() => ({name: 'host pid-text', auth: 'pi1', host: 'pid-text',
      body: ev({type: 'working', detail: {source: 'pi', pid: 4242}})}));
    // The full server also lists sessions in the background. That reader can
    // consume the good reply meant for authentication. Use the same event
    // handler without the listing worker only for the two-read fault cases.
    const fault = await scratchHome('front-event-fault-');
    isolated = new Side('event', fault, 'MESH_FRONT_STATE_WEB');
    prepareStart(fault.confDir);
    const faultToken = fs.readFileSync(path.join(fault.confDir, 'token'), 'utf8').trim();
    scripted = await scriptedHost(isolated.socket);
    await isolated.startServer();
    steps.push(...hostSteps);

    const observed: Record<string, unknown> = {};
    for (const make of steps) {
      const step = make();
      const request = requestOf(step, step.host ? faultToken : token);
      const observe = async (port: number): Promise<unknown> => {
        if (step.host) {
          scripted!.mode.value = step.host;
          scripted!.lists.count = 0;
        }
        const {data} = await exchange(port, request, {quiet: 3000});
        let response: unknown;
        try { response = normalise(parseResponse(data)); }
        catch (error) { response = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
        if (!step.host) return {response};
        assert.equal(scripted!.lists.count, 2, step.name);
        return {response, routeRead: true};
      };
      assert.ok(!Object.hasOwn(observed, step.name), `one step per name: ${step.name}`);
      observed[step.name] = await observe(step.host ? fault.port : where.port);
    }
    assert.ok(host.ops.includes('cancel_submit'), `a turn after a finished one withdraws the notice: ${[...new Set(host.ops)]}`);

    // Writers and readers on one keep-alive connection: an applied event, its duplicate, an invalid one, a stale one.
    const X = {source: 'codex'};
    const batch = (prefix: string): Buffer => Buffer.concat([
      requestOf({name: '', auth: 'agent2', body: ev({type: 'working', id: `${prefix}1`, detail: X})}, token, true),
      requestOf({name: '', auth: 'agent2', body: ev({type: 'working', id: `${prefix}1`, detail: X})}, token, true),
      requestOf({name: '', auth: 'agent2', body: '{'}, token, true),
      requestOf({name: '', auth: 'agent2', body: ev({type: 'done', id: `${prefix}2`, detail: X})}, token, true),
      requestOf({name: '', auth: 'agent2', body: ev({type: 'working', id: `${prefix}3`, at: now() - 50, detail: X})}, token),
    ]);
    const pipelined = responses((await exchange(where.port, batch('k'), {quiet: 3000})).data);
    assert.equal(pipelined.length, 5);
    observed.pipelined = pipelined;

    // The token bucket: 30 at once, then 429 before the body is read, on a pipelined burst. The refill
    // (10 per second) depends on the server's speed: the first 30 answers are compared one by one, and each
    // of the rest must be one of the two recorded answers (400 until the refill, 429), with a 429 among them.
    const burst = (name: string): Buffer => Buffer.concat(Array.from({length: 45}, (_, i) =>
      requestOf({name: '', auth: name, body: '{"type":"nope"}'}, token, i < 44)));
    const answers = responses((await exchange(where.port, burst('burst1'), {quiet: 3000})).data);
    assert.equal(answers.length, 45);
    observed['burst: the first 30'] = answers.slice(0, 30);
    assert.ok(answers.some(r => r.status === 429), 'the bucket empties');
    const limited = answers.find(r => r.status === 429)!;
    assert.deepEqual(limited.headers.find(([n]) => n === 'retry-after'), ['retry-after', '1']);
    for (const r of answers.slice(30))
      assert.ok(isDeepStrictEqual(r, answers[0]) || isDeepStrictEqual(r, limited), `a tail answer is the 400 or the 429: ${JSON.stringify(r)}`);
    observed['burst: the 429'] = limited;

    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(name => !isDeepStrictEqual(observed[name], recorded[name]))
      .map(name => `${name}:\n  recorded ${JSON.stringify(recorded[name]).slice(0, 600)}\n  mesh-web ${JSON.stringify(observed[name]).slice(0, 600)}`);
    t.diagnostic(`${Object.keys(recorded).length} answers checked`);
    assert.deepEqual(failures, [], failures.join('\n'));
  } finally {
    if (isolated) {
      await isolated.stopServer();
      scripted?.server.close();
      removeScratch(isolated.where.scratch);
    }
    if (server) await stopServer(server);
    host?.server.close();
    removeScratch(where.scratch);
  }
});
