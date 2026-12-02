// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The deployed pair stopped hard, one process at a time: mesh-web itself (MESH_WEB_CMD, the production composition)
// with server.py behind it (MESH_FRONT=1, MESH_FRONT_OWNS_STATE=1) on one configuration directory, a real native PTY
// host with fake Codex agents (tests/web-front-production-lib.ts).
//
// - SIGKILL of mesh-web during an approved restart, server.py alive: the store's owner lock is free at once, server.py
//   keeps running and answering on its socket, a new mesh-web starts on the same directory and serves the same state
//   (a claimed request listed), and the interrupted execution is reported execution_unknown, never run again.
// - SIGKILL of server.py, mesh-web alive: every declared route remains local, including dictation, and a restart
//   still runs. A new server.py answers again on its socket.
// - Logout-all through mesh-web: at once, the browser cookie of the old generation is refused by mesh-web and
//   by server.py on its socket, and the cookie of the new generation is admitted.
// - Half the flags: server.py behind the front without MESH_FRONT_OWNS_STATE=1, or on its own, owns the store, so
//   mesh-web and it refuse each other, in either start order, with one line.
//   mesh-web without its agent hook table beside the static root stops with one line, not an exception.
// - The push notifier on the default composition: with a subscription, at most one native listing round (counted in
//   the PTY host's `list` requests, against those of one GET /api/sessions) per tick of five seconds; none without.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {alive, http, production, REFUSED, REQUEST, type Production} from './web-front-production-lib.ts';
import {backendSocket, exchange, fakePtyHost, parseResponse, sleep, startBackendPython, startFront} from './web-front-lib.ts';
import {boundBehind} from './web-front-real-pair-lib.ts';
import {HOST} from './web-front-sides-lib.ts';

const PYTHON = process.env.MESH_PYTHON || 'python3';

/** Every route server.py declares, as `method pattern` (ocaml/server_auth/test/python-routes.txt). */
function declaredRoutes(): [string, string, string][] {
  return fs.readFileSync(path.join(REPO, 'ocaml/server_auth/test/python-routes.txt'), 'utf8').split('\n')
    .filter(line => line.trim() !== '').map(line => line.split(' ').slice(0, 3) as [string, string, string]);
}

/** The status of one request to `port`, 0 when no status line came within 5 s. */
function statusOf(port: number, raw: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    let head = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(raw));
    const timer = setTimeout(() => { socket.destroy(); resolve(0); }, 5000);
    socket.on('data', chunk => {
      head += chunk.toString('latin1');
      const line = /^HTTP\/1\.1 (\d{3})/.exec(head);
      if (line) { clearTimeout(timer); socket.destroy(); resolve(Number(line[1])); }
    });
    socket.on('error', error => { clearTimeout(timer); reject(error); });
    socket.on('end', () => { clearTimeout(timer); resolve(0); });
  });
}

/** One request on server.py's own socket: its status. */
function direct(socketPath: string, raw: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(socketPath, () => socket.write(raw));
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => resolve(parseResponse(Buffer.concat(chunks)).status));
  });
}

/** Whether another process could take the store's owner lock now (flock, as the owner takes it). */
function lockFree(lock: string): boolean {
  const result = spawnSync('flock', ['-n', '-E', '75', lock, 'true'], {encoding: 'utf8'});
  if (result.error) throw result.error;
  return result.status === 0;
}

/** cookiegen.cookie_value: the browser cookie of `generation`. */
function cookieOf(token: string, generation: number): string {
  return crypto.createHmac('sha256', token).update(generation === 0 ? 'session-mesh' : `session-mesh\0gen=${generation}`).digest('hex');
}

function withCookie(method: string, target: string, cookie: string, body?: string): Buffer {
  const payload = Buffer.from(body ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nCookie: mesh_auth=${cookie}\r\n` +
    `Origin: http://${HOST}\r\n` + (body === undefined ? '' : 'Content-Type: application/json\r\n') +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

/** A process run to its end (a start expected to be refused): exit status and output. */
function ended(command: string, args: string[], env: NodeJS.ProcessEnv, bound = 60_000):
  Promise<{code: number | null; signal: string | null; output: string}> {
  const child = spawn(command, args, {cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe']});
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), bound);
  return new Promise(resolve => child.on('close', (code, signal) => { clearTimeout(timer); resolve({code, signal, output}); }));
}

async function killed(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.kill('SIGKILL');
  await closed;
}

test('SIGKILL of either process of the pair, and logout-all through it', {
  timeout: 900_000, skip: process.platform === 'linux' ? false : 'reads /proc, flock(1)'}, async () => {
  let backend: ChildProcess | null = null;
  let fixture: Production;
  try {
    fixture = await production('pair-kill-', {probe: 'MESH_WEB_CMD', beforeServer: async at => { backend = await startBackendPython(at); }});
  } catch (error) {
    if (backend) await stopServer(backend).catch(() => undefined);
    throw error;
  }
  const {where, side, log, database, launches, agentPid, send, row, askAndClaim, approve, settled, restartServer, cleanup} = fixture;
  const socketPath = backendSocket(where.env.XDG_RUNTIME_DIR!, where.port);
  const lock = `${database}.lock`;
  const dictation = (): Buffer => http('GET', '/api/transcribe/config', side.token, 'bearer');
  const hups = (pid: number): boolean => {
    const file = `${log}.cx2.hup`;
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').includes(String(pid));
  };
  try {
    const backendRoutes = await boundBehind(where, side.token, declaredRoutes().map(([m, p]) => [m, p] as [string, string]));
    assert.ok(backendRoutes.includes('GET /api/transcribe/config'), `the backend binds dictation: ${backendRoutes.join(', ')}`);
    assert.equal(lockFree(lock), false, 'mesh-web holds the owner lock');

    // ---- SIGKILL of mesh-web while an approved restart of cx2 is stopping its agent
    const waiting = await askAndClaim('cx1', {action: 'restart'});
    const running = await askAndClaim('cx2', {action: 'restart'});
    const before = agentPid('cx2');
    const decided = approve(running.id, running.claim);
    await waitFor('the stop of cx2\'s agent begun', 60000, () => hups(before));
    assert.equal(row(running.id).state, 'executing');
    const python = backend!;
    await side.killServer();
    await decided;
    assert.equal(lockFree(lock), true, 'the owner lock is free once mesh-web is killed');
    assert.ok(alive(python.pid!), 'server.py keeps running');
    assert.equal(await direct(socketPath, dictation()), 200, 'server.py answers on its socket');
    await restartServer();
    assert.equal(lockFree(lock), false, 'the new mesh-web holds the owner lock');
    assert.equal(row(running.id).state, 'execution_unknown', 'the interrupted execution, reported at the new start');
    const listing = await send('GET', '/api/sessions', 'cookie-origin');
    assert.equal(listing.status, 200, listing.body);
    assert.ok(((JSON.parse(listing.body) as {sessionRequests?: {id: string}[]}).sessionRequests ?? []).some(r => r.id === waiting.id),
      'the new mesh-web lists the request claimed before the kill');
    assert.equal((await send('GET', '/api/transcribe/config', 'bearer')).status, 200, 'the new mesh-web answers dictation');
    assert.equal(python.exitCode, null, 'server.py was not restarted');
    await sleep(3000);
    assert.equal(launches('cx2').length, 1, 'the interrupted restart is not run again');

    // ---- SIGKILL of server.py, mesh-web alive
    await killed(python);
    backend = null;
    // Every declared route is served locally, including the routes still bound on the backend's socket.
    const unreachable: string[] = [];
    for (const [method, pattern, admission] of declaredRoutes()) {
      // logout-all ignores its body, as server.py does, and revokes the cookie every probe below carries: mesh-web
      // answers it natively (checked at the end of this test), it is not a forwarded route
      if (pattern === '/api/logout-all') continue;
      const target = method === 'STATIC' ? '/static/i18n/en.json' : pattern.replace(/\{[^}]+\}/g, 'none-such');
      const auth = admission === 'session_token_only' ? 'cx1' : 'cookie-origin';
      const verb = method === 'STATIC' ? 'GET' : method;
      // an invalid body: a native route refuses it before any effect
      const status = await statusOf(where.port, http(verb, target, side.token, auth, ['GET', 'DELETE'].includes(verb) ? undefined : 'x'));
      if (status === 502) unreachable.push(`${method} ${pattern}`);
    }
    assert.deepEqual(unreachable, [], 'all declared routes are served with server.py killed');
    for (const [method, target, auth, body] of [
      ['GET', '/api/sessions', 'cookie-origin', undefined], ['GET', `${REQUEST}?view=control`, 'cx1', undefined],
      ['GET', '/api/history', 'cookie-origin', undefined], ['GET', '/api/push/key', 'cookie-origin', undefined],
      ['GET', '/api/transcribe/config', 'bearer', undefined],
    ] as const) {
      const answer = await send(method, target, auth, body);
      assert.equal(answer.status, 200, `${method} ${target} with server.py killed: ${answer.body}`);
    }
    const run = await approve(waiting.id, waiting.claim);
    assert.ok(!(run instanceof Error), String(run));
    assert.equal((run as {status: number}).status, 200, (run as {body: string}).body);
    await waitFor('a restart run with server.py killed', 60000, () => row(waiting.id).state === 'completed');
    await settled('cx1', 2);
    backend = await startBackendPython(where);
    assert.equal(await direct(socketPath, dictation()), 200, 'server.py started again answers on its socket');

    // ---- logout-all through mesh-web, with the cookie generation read by both processes
    const old = cookieOf(side.token, 0);
    assert.equal((await side.send(withCookie('GET', '/api/sessions', old))).status, 200, 'the cookie admitted before');
    const out = await side.send(withCookie('POST', '/api/logout-all', old, '{}'));
    assert.equal(out.status, 200, out.body);
    const generation = (JSON.parse(out.body) as {generation: number}).generation;
    assert.equal(generation, 1);
    assert.equal(fs.readFileSync(path.join(where.confDir, 'cookie-generation'), 'utf8').trim(), '1');
    // at once: no window in which mesh-web's cached generation admits the revoked cookie
    assert.equal((await side.send(withCookie('GET', '/api/sessions', old))).status, 401, 'native: the old cookie refused');
    assert.equal((await side.send(withCookie('GET', '/api/transcribe/config', old))).status, 401, 'dictation refuses the old cookie');
    assert.equal(await direct(socketPath, withCookie('GET', '/api/transcribe/config', old)), 401, 'the backend refuses the old cookie');
    const fresh = cookieOf(side.token, generation);
    assert.equal((await side.send(withCookie('GET', '/api/sessions', fresh))).status, 200, 'native: the new cookie admitted');
    assert.equal((await side.send(withCookie('GET', '/api/transcribe/config', fresh))).status, 200, 'dictation admits the new cookie');
    assert.equal(await direct(socketPath, withCookie('GET', '/api/transcribe/config', fresh)), 200, 'the backend admits the new cookie');
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- mesh-web output ---\n${side.output()}`, {cause: error});
  } finally {
    if (backend) await stopServer(backend).catch(() => undefined);
    await cleanup();
  }
});

/** A scratch home with a token and an empty scripted PTY host, for the starts below. */
async function bare(prefix: string): Promise<{where: Scratch; host: net.Server; lists: () => number}> {
  const where = await scratchHome(prefix);
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(where.confDir, 'token'), crypto.randomBytes(32).toString('hex') + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  let count = 0;
  const host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => { count += 1; return []; });
  return {where, host, lists: () => count};
}

const STORE_REFUSED = /^session-mesh: refusing to start: .*session-request store/m;

test('the pair refuses half of its flags, in either start order', {timeout: 600_000}, async () => {
  const {where, host} = await bare('pair-flags-');
  const meshWeb = nativeProbe('MESH_WEB_CMD');
  try {
    // mesh-web first: server.py behind it without MESH_FRONT_OWNS_STATE=1, or on its own, is refused
    const front = await startFront(where.env, where.port);
    try {
      const behind = await ended(PYTHON, ['server.py'], {...where.env, MESH_FRONT: '1'});
      assert.notEqual(behind.code, 0, behind.output);
      assert.match(behind.output, STORE_REFUSED, `MESH_FRONT=1 alone behind mesh-web:\n${behind.output}`);
      const alone = await ended(PYTHON, ['server.py'], where.env);
      assert.notEqual(alone.code, 0, alone.output);
      assert.match(alone.output, STORE_REFUSED, `server.py on its own beside mesh-web:\n${alone.output}`);
    } finally { await front.stop(); }

    // server.py first, owning the store: mesh-web is refused with one line, exit status 75
    for (const [label, start] of [
      ['MESH_FRONT=1 alone', () => startBackendPython(where, {frontOwnsState: false})],
      ['on its own', async () => {
        const started = await runServer(where);
        assert.equal(started.result.listened, true, started.result.output);
        return started.child;
      }],
    ] as const) {
      const python = await start();
      try {
        const refused = await ended(meshWeb, [path.join(REPO, 'static')], where.env);
        assert.deepEqual([refused.code, refused.signal], [75, null], `mesh-web after server.py ${label}:\n${refused.output}`);
        assert.match(refused.output.trim(), REFUSED, `one line:\n${refused.output}`);
      } finally { await stopServer(python); }
    }

    // and the full set, server.py first: both start
    const python = await startBackendPython(where);
    try {
      const front = await startFront(where.env, where.port);
      await front.stop();
    } finally { await stopServer(python); }

    // an installation without its agent hook table (read beside the static root): one line, exit status 2
    const install = path.join(where.scratch, 'install');
    fs.mkdirSync(path.join(install, 'static'), {recursive: true});
    const missing = await ended(meshWeb, [path.join(install, 'static')], where.env);
    assert.deepEqual([missing.code, missing.signal], [2, null], missing.output);
    assert.match(missing.output, /^mesh-web: agent-hooks\.json cannot be read: .*No such file or directory$/m, missing.output);
    assert.doesNotMatch(missing.output, /Fatal error|exception/, missing.output);
  } finally {
    host.close();
    removeScratch(where.scratch);
  }
});

test('the push notifier of the default composition lists at most once per tick, and only with a subscription', {timeout: 300_000}, async () => {
  const {where, host, lists} = await bare('pair-push-');
  const push = path.join(where.confDir, 'push.json');
  let backend: ChildProcess | null = null;
  let front: Awaited<ReturnType<typeof startFront>> | null = null;
  try {
    backend = await startBackendPython(where);
    front = await startFront(where.env, where.port);
    const window = async (): Promise<number> => { const start = lists(); await sleep(15_500); return lists() - start; };
    await sleep(2000);   // the start's own listing rounds
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const one = lists();
    const listed = parseResponse((await exchange(where.port, `GET /api/sessions HTTP/1.1\r\nHost: ${HOST}\r\n` +
      `Authorization: Bearer ${token}\r\nConnection: close\r\n\r\n`, {first: 45_000})).data);
    assert.equal(listed.status, 200, listed.body.toString('utf8'));
    // one native listing round, as GET /api/sessions runs it: its host `list` requests
    const perRound = lists() - one;
    assert.ok(perRound >= 1, 'a listing round asks the PTY host');
    const without = await window();
    fs.writeFileSync(push, JSON.stringify([{endpoint: 'https://fcm.googleapis.com/fcm/send/pair-test',
      keys: {p256dh: 'B'.repeat(87), auth: 'A'.repeat(22)}}]), {mode: 0o600});
    await sleep(5500);   // the tick in progress
    const withSub = await window();
    const extra = withSub - without;
    // three ticks of five seconds in the window, a fourth when a tick falls on its edge: at most one listing round
    // each (a round may ask the host fewer times than GET /api/sessions did, never more), and the notifier did run
    assert.ok(extra >= 3 && extra <= 4 * perRound,
      `host lists of the notifier in 15.5 s: ${extra}, ${perRound} per round (${withSub} with a subscription, ${without} without)`);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- mesh-web output ---\n${front?.output() ?? ''}`, {cause: error});
  } finally {
    await front?.stop();
    if (backend) await stopServer(backend).catch(() => undefined);
    host.close();
    removeScratch(where.scratch);
  }
});
