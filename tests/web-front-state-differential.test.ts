// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/event answered on the front's state hub (ocaml/front_state, ocaml/web/state_routes.ml) against
// server.py. mesh-web keeps the route forwarded while server.py owns the event state its listing reads; the
// test server web/test/front_state_web.exe binds it, with no server.py behind it (a forwarded request is a
// 502). Both servers get the same requests in the same order, on one scripted PTY host, so each process's
// event state (token buckets, deduplication, ordering) goes through the same sequence: every answer must be
// equal byte for byte, but for the headers each server writes for itself (date, server, connection).
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {freePort, removeScratch, REPO, runServer, scratchHome, stopServer} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, exchange, parseResponse, sleep, type Parsed} from './web-front-lib.ts';

const FRONT_STATE_WEB = nativeProbe('MESH_FRONT_STATE_WEB');
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);   // as the other front differential tests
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

async function startStateFront(env: NodeJS.ProcessEnv, port: number): Promise<{stop: () => Promise<void>; output: () => string}> {
  let output = '';
  const child: ChildProcess = spawn(FRONT_STATE_WEB, [path.join(REPO, 'static')], {env, stdio: ['ignore', 'pipe', 'pipe']});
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
    if (output.includes('mesh-web on') && await accepts(port)) return {stop, output: () => output};
    await sleep(25);
  }
  await stop();
  throw new Error(`front_state_web did not listen:\n${output}`);
}

test('the hub answers POST /api/event as server.py does', {timeout: 600_000}, async () => {
  const where = await scratchHome('front-state-');
  let python: ChildProcess | undefined;
  let front: {stop: () => Promise<void>; output: () => string} | undefined;
  let host: Host | undefined;
  try {
    host = await scriptedHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'));
    const started = await runServer(where);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const generation = path.join(where.confDir, 'cookie-generation');
    if (!fs.existsSync(generation)) fs.writeFileSync(generation, '0\n', {mode: 0o600});
    const frontPort = await freePort();
    front = await startStateFront({...where.env, MESH_PORT: String(frontPort)}, frontPort);

    const control = parseResponse((await exchange(frontPort, requestOf({name: 'control', auth: 'bearer', method: 'GET',
      path: '/api/sessions'}, token))).data);
    assert.equal(control.status, 502, 'the front has no backend: /api/sessions stays forwarded');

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
    steps.push(...hostSteps);

    const failures: string[] = [];
    for (const make of steps) {
      const step = make();
      const request = requestOf(step, token);
      const observe = async (port: number): Promise<unknown> => {
        host!.mode.value = step.host ?? 'normal';
        host!.lists.count = 0;
        const {data} = await exchange(port, request, {quiet: 3000});
        let response: unknown;
        try { response = normalise(parseResponse(data)); }
        catch (error) { response = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
        // the deformed list must be the route's own read, after the authentication's: at least two lists (a
        // finished turn also starts server.py's wake dispatcher, which lists the host on its own schedule)
        return step.host ? {response, routeRead: host!.lists.count >= 2} : {response};
      };
      const expected = await observe(where.port);
      const actual = await observe(frontPort);
      try { assert.deepEqual(actual, expected); }
      catch { failures.push(`${step.name}\n  python ${JSON.stringify(expected).slice(0, 600)}\n  front  ${JSON.stringify(actual).slice(0, 600)}`); }
    }
    host.mode.value = 'normal';
    assert.deepEqual(failures, [], failures.join('\n'));
    assert.ok(host.ops.includes('cancel_submit'), `a turn after a finished one withdraws the notice on both: ${[...new Set(host.ops)]}`);

    // Writers and readers on one keep-alive connection: an applied event, its duplicate, an invalid one, a stale one.
    const X = {source: 'codex'};
    const batch = (prefix: string): Buffer => Buffer.concat([
      requestOf({name: '', auth: 'agent2', body: ev({type: 'working', id: `${prefix}1`, detail: X})}, token, true),
      requestOf({name: '', auth: 'agent2', body: ev({type: 'working', id: `${prefix}1`, detail: X})}, token, true),
      requestOf({name: '', auth: 'agent2', body: '{'}, token, true),
      requestOf({name: '', auth: 'agent2', body: ev({type: 'done', id: `${prefix}2`, detail: X})}, token, true),
      requestOf({name: '', auth: 'agent2', body: ev({type: 'working', id: `${prefix}3`, at: now() - 50, detail: X})}, token),
    ]);
    const viaPython = responses((await exchange(where.port, batch('k'), {quiet: 3000})).data);
    const viaFront = responses((await exchange(frontPort, batch('k'), {quiet: 3000})).data);
    assert.equal(viaPython.length, 5);
    assert.deepEqual(viaFront, viaPython, 'pipelined');

    // The token bucket: 30 at once, then 429 before the body is read, on a pipelined burst. The refill
    // (10 per second) depends on each server's speed: the first 30 answers are compared one by one, and
    // each of the rest must be one of the two answers (400 until the refill, 429), with a 429 among them.
    const burst = (name: string): Buffer => Buffer.concat(Array.from({length: 45}, (_, i) =>
      requestOf({name: '', auth: name, body: '{"type":"nope"}'}, token, i < 44)));
    const burstPython = responses((await exchange(where.port, burst('burst1'), {quiet: 3000})).data);
    const burstFront = responses((await exchange(frontPort, burst('burst2'), {quiet: 3000})).data);
    assert.equal(burstPython.length, 45);
    assert.equal(burstFront.length, 45);
    assert.deepEqual(burstFront.slice(0, 30), burstPython.slice(0, 30), 'the bucket holds 30');
    const kinds = (list: Normal[]): string[] => [...new Set(list.map(r => JSON.stringify(r)))].sort();
    const allowed = new Set(kinds(burstPython.slice(30)).concat(kinds(burstFront.slice(30))));
    assert.ok(allowed.size <= 2, 'only the 400 and the 429 answers');
    for (const list of [burstPython, burstFront]) {
      for (const r of list.slice(30)) assert.ok(r.status === 400 || r.status === 429, 'a tail answer is a 400 or a 429');
      assert.ok(list.some(r => r.status === 429), 'the bucket empties');
    }
    const limited = burstPython.find(r => r.status === 429)!;
    assert.deepEqual(limited.headers.find(([n]) => n === 'retry-after'), ['retry-after', '1']);
  } finally {
    await front?.stop();
    if (python) await stopServer(python);
    host?.server.close();
    removeScratch(where.scratch);
  }
});
