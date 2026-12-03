// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The deployed pair: mesh-web itself (MESH_WEB_CMD) on the real port, server.py behind it (MESH_FRONT=1 and
// MESH_FRONT_OWNS_STATE=1, on its Unix socket), one configuration directory, a real native PTY host with fake Codex
// agents (tests/web-front-production-lib.ts).
//
// - mesh-web is the only owner of the session-request store: it holds the database and its lock file open, server.py
//   neither (/proc), and a server.py started on its own (no front) on the same directory refuses to start.
// - server.py behind it binds only the routes mesh-web forwards (FORWARDED: the six dictation routes): on its own socket
//   each of them answers an OPTIONS with 405 (bound; nothing runs), every other route of its table, the sign-in and
//   the two logouts included, is a 404.
// - server.py behind it writes none of the state mesh-web owns: with mesh-web paused (it keeps its lock and its port),
//   a server.py started again behind it runs over three of its snapshot rounds, and each file is left in a state its
//   owner would rewrite: the recovery snapshot and pending.json (snapshot loop, idle watcher), a pending message with
//   a remembered Claude wake line of a gone incarnation (agent wakes), a push subscription (push notifier, through
//   its listing), a protected-folder history with a duplicate (accounts refresh). They, the identity registry and
//   the mailbox stay as they were, and no History index (history.json, history.sqlite) is written.
// - The eight /api/session-actions routes are mesh-web's: none is forwarded (no 502); an approved restart runs once;
//   GET /api/sessions lists the pending requests from the same store.
// - They do not depend on server.py: with server.py stopped, a forwarded route answers 502 while the eight routes
//   answer as before, the listing, event, organisation, configuration, push, mail and History routes are not forwarded
//   either, and of every route server.py declares (ocaml/server_auth/test/python-routes.txt) only FORWARDED answers
//   502; a restart still runs; a server.py started again behind the running mesh-web (a store it does not own)
//   starts, and the forwarded route answers again.
// - The sign-in group is mesh-web's: a browser signs in on mesh-web, and the cookie it gets is accepted by mesh-web and
//   by server.py behind it (a forwarded dictation route); a logout-all on mesh-web raises the generation once, and the
//   old cookie is then refused by both, on mesh-web's port and on server.py's own socket, while a new sign-in works on
//   both.
// - Behind a front that does not say it owns the state (MESH_FRONT_FORWARD_WEB, no MESH_FRONT_OWNS_STATE), server.py
//   owns the store and runs the session actions, as on its own. MESH_FRONT_OWNS_STATE=1 alone is refused.
import assert from 'node:assert/strict';
import {type ChildProcess, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, runServer, scratchHome, stopServer} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {actions, http, production, REQUEST, type Production} from './web-front-production-lib.ts';
import {HOST, type Normal} from './web-front-sides-lib.ts';
import {backendSocket, parseResponse, sleep, startBackendPython} from './web-front-lib.ts';

/** The targets of the open file descriptors of process ``pid``. */
function openFiles(pid: number): string[] {
  const fds = `/proc/${pid}/fd`;
  return fs.readdirSync(fds).map(fd => { try { return fs.readlinkSync(`${fds}/${fd}`); } catch { return ''; } });
}

/** One request on server.py's own socket (behind the front): its status and body. */
function direct(socketPath: string, raw: Buffer): Promise<{status: number; body: string}> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(socketPath, () => socket.write(raw));
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const parsed = parseResponse(Buffer.concat(chunks));
      resolve({status: parsed.status, body: parsed.body.toString('utf8')});
    });
  });
}

/** The routes mesh-web forwards to server.py behind it (server.py's FRONT_FORWARDED_ROUTES). */
const FORWARDED = [
  'GET /api/transcribe/config', 'POST /api/transcribe', 'GET /api/transcribe/request/{request_id}',
  'GET /api/transcribe/{job_id}', 'POST /api/transcribe/{job_id}/cancel', 'POST /api/transcribe/{job_id}/settle',
];

/** Every route server.py declares: method, path pattern and admission class (ocaml/server_auth/test/python-routes.txt). */
function declaredRoutes(): [string, string, string][] {
  return fs.readFileSync(path.join(REPO, 'ocaml/server_auth/test/python-routes.txt'), 'utf8').split('\n')
    .filter(line => line.trim() !== '').map(line => line.split(' ').slice(0, 3) as [string, string, string]);
}

/** The status of one request to mesh-web's port, 0 when no status line came within 5 s (a stream mesh-web holds). */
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

/** A message from cx1 to cx2 queued in the mailbox through agentmail.send, with the PTY host's list as the live set;
 * returns the remembered Claude wake lines file (wake-lines.json in the private socket directory). */
async function seedMail(hostSocket: string, env: NodeJS.ProcessEnv): Promise<string> {
  const listed = await hostRequest(hostSocket, {op: 'list'}) as {name: string; created: number; meta: Record<string, string>}[];
  const live = listed.map(item => ({id: item.name, created: item.created, agent: item.meta.known_agent || item.meta.agent}));
  const result = spawnSync(process.env.MESH_PYTHON || 'python3', ['-c',
    'import json, sys, agentmail, claudewake, ptyhost, wakestate\nlive = json.loads(sys.argv[1])\n'
    + 'by = {i["id"]: i for i in live}\nagentmail.send(by["cx1"], by["cx2"], "message", "pair test", live)\n'
    + 'print(claudewake.wake_directory(ptyhost.SOCK.parent / claudewake.DIRECTORY_NAME) / wakestate.STATE_FILE)',
  JSON.stringify(live)], {cwd: REPO, env, encoding: 'utf8', timeout: 30_000});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

/** Each file's modification time and content ('absent' when there is none). */
function states(files: string[]): string[] {
  return files.map(file => {
    try { return `${fs.statSync(file, {bigint: true}).mtimeNs} ${fs.readFileSync(file, 'utf8')}`; } catch { return 'absent'; }
  });
}

/** The fixture with server.py started behind the front first; a failure of the front's start stops server.py too. */
async function pair(prefix: string, probe: string, frontOwnsState: boolean): Promise<Production & {backend: ChildProcess}> {
  let backend: ChildProcess | null = null;
  try {
    const fixture = await production(prefix, {probe, beforeServer: async at => { backend = await startBackendPython(at, {frontOwnsState}); }});
    return {...fixture, backend: backend!};
  } catch (error) {
    if (backend) await stopServer(backend).catch(() => undefined);
    throw error;
  }
}

test('mesh-web owns the session-request store and its routes, server.py behind it opens none of it', {
  timeout: 600_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  const fixture = await pair('front-pair-', 'MESH_WEB_CMD', true);
  const {where, side, database, settled, row, askAndClaim, approve, send, cleanup} = fixture;
  let backend: ChildProcess | null = fixture.backend;
  /** The status of each of the eight routes on a restart request already completed (the read-only and refused
   * calls: each may be sent again with the same answer). */
  const eight = async (id: string): Promise<number[]> => [
    (await send('GET', `${REQUEST}?view=control`, 'cx1')).status,
    (await send('GET', `${REQUEST}?id=${id}`, 'cx1')).status,
    (await send('POST', REQUEST, 'cx1', '{}')).status,
    (await send('GET', '/api/session-actions/@self/accounts', 'cx1')).status,
    (await send('POST', '/api/session-actions/operator/switch', 'cookie-origin', '{}')).status,
    (await send('GET', `/api/session-actions/operator/switch/${id}`, 'cookie-origin')).status,
    (await send('POST', actions(id, 'claim'), 'cookie-origin', '{}')).status,
    (await send('POST', actions(id, 'decision'), 'cookie-origin', '{}')).status,
    (await send('POST', actions(id, 'recover-fence'), 'cookie-origin', '{}')).status,
  ];
  try {
    let python = backend;
    // one owner of the store
    const front = openFiles(side.child!.pid!);
    assert.ok(front.includes(database), `mesh-web holds the store open: ${front.join(' ')}`);
    assert.ok(front.includes(`${database}.lock`), `mesh-web holds the owner lock: ${front.join(' ')}`);
    const behind = openFiles(python.pid!);
    assert.deepEqual(behind.filter(f => f.includes('session-requests')), [], 'server.py opens nothing of the store');
    const alone = await runServer(where);
    if (alone.result.listened) await stopServer(alone.child);
    assert.equal(alone.result.listened, false, 'a server.py on its own does not start beside mesh-web');
    assert.match(alone.output(), /session-mesh: refusing to start: .*session-request store/, alone.output());

    // server.py binds only the routes mesh-web forwards: on its own socket, each of them answers an OPTIONS with 405
    // (bound, not for this method; nothing runs, a logout included), every other route of server.py's table is a 404
    const socketPath = backendSocket(where.env.XDG_RUNTIME_DIR!, where.port);
    const bound: string[] = [];
    for (const [method, pattern, admission] of declaredRoutes()) {
      const target = method === 'STATIC' ? '/static/i18n/en.json' : pattern.replace(/\{[^}]+\}/g, 'none-such');
      const auth = admission === 'session_token_only' ? 'cx1' : 'cookie-origin';
      const route = `${method} ${pattern}`;
      if (FORWARDED.includes(route)) {
        const answer = await direct(socketPath, http('OPTIONS', target, side.token, auth));
        assert.equal(answer.status, 405, `server.py behind the front binds ${route}: ${answer.body}`);
        continue;
      }
      const verb = method === 'STATIC' ? 'GET' : method;
      const answer = await direct(socketPath, http(verb, target, side.token, auth, ['GET', 'DELETE'].includes(verb) ? undefined : 'x'));
      if (answer.status !== 404) bound.push(`${route} ${answer.status}`);
    }
    assert.deepEqual(bound, [], 'server.py behind the front binds no route mesh-web serves');
    const dictation = await direct(socketPath, http('GET', '/api/transcribe/config', side.token, 'bearer'));
    assert.equal(dictation.status, 200, dictation.body);
    assert.equal((JSON.parse(dictation.body) as {enabled: boolean}).enabled, false, 'server.py behind the front answers its dictation');

    // server.py writes nothing mesh-web owns: mesh-web paused, two files left as their owner would rewrite them
    const conf = (name: string): string => path.join(where.confDir, name);
    const snapshotFile = conf('sessions-snapshot.json');
    const historyIndex = ['history.json', 'history.sqlite'].map(name => path.join(where.home, '.cache', 'session-mesh', name));
    const recorded = (): {live: unknown[]} | null => {
      try { return JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as {live: unknown[]}; } catch { return null; }
    };
    await waitFor('mesh-web recording the live sessions', 60000, () => (recorded()?.live.length ?? 0) > 0);
    side.child!.kill('SIGSTOP');
    try {
      const snapshot = recorded()!;
      fs.writeFileSync(snapshotFile, JSON.stringify({...snapshot, live: []}));
      fs.writeFileSync(conf('pending.json'), JSON.stringify({999999: {since: 0, agent_pid: 999999}}));
      // work for the other writers mesh-web owns: a pending message and a remembered wake line of a gone incarnation
      // (the agent wakes forget it), a push subscription (the push notifier), a protected-folder history holding a
      // duplicate (the accounts refresh rewrites it); each file is put back before mesh-web resumes
      const wakeLines = await seedMail(side.socket, where.env);
      const seeded = [...['agent-mail.json', 'push.json', 'accounts-protected.json'].map(conf), wakeLines];
      const kept = seeded.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
      const wakeDir = path.dirname(wakeLines), madeWakeDir = !fs.existsSync(wakeDir);
      fs.mkdirSync(wakeDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(wakeLines, JSON.stringify({version: 1, lines: [{name: 'gone', created: 1, id: 'pair', at: 1, state: 'confirmed'}]}));
      fs.writeFileSync(conf('push.json'), JSON.stringify([{endpoint: 'https://fcm.googleapis.com/fcm/send/pair-test',
        keys: {p256dh: 'B'.repeat(87), auth: 'A'.repeat(22)}}]));
      fs.writeFileSync(conf('accounts-protected.json'), JSON.stringify(['/pair/login', '/pair/login']));
      const watched = [...['sessions-snapshot.json', 'pending.json', 'session-identities.json'].map(conf), ...seeded];
      const before = states(watched);
      // a server.py started again behind the paused front, with mesh-web's History index set aside: it indexes nothing
      await stopServer(python);
      for (const file of historyIndex) if (fs.existsSync(file)) fs.renameSync(file, `${file}.aside`);
      try {
        python = backend = await startBackendPython(where);
        await sleep(32_000);   // three of server.py's snapshot rounds (SNAPSHOT_EVERY), six of its idle watcher's
        assert.deepEqual(states(watched), before, 'server.py behind the front wrote none of the files mesh-web owns');
        assert.deepEqual(states(historyIndex), ['absent', 'absent'], 'server.py behind the front writes no History index');
      } finally {
        for (const file of historyIndex) if (fs.existsSync(`${file}.aside`)) fs.renameSync(`${file}.aside`, file);
        seeded.forEach((file, i) => { if (kept[i] === null) fs.rmSync(file, {force: true}); else fs.writeFileSync(file, kept[i]!); });
        if (madeWakeDir) fs.rmSync(wakeDir, {recursive: true, force: true});
      }
    } finally { side.child!.kill('SIGCONT'); }

    // the eight routes, natively: a restart asked, claimed, listed, approved and run once
    const asked = await askAndClaim('cx1', {action: 'restart'});
    await waitFor('GET /api/sessions listing the claimed request', 30000, async () => {
      const listing = await send('GET', '/api/sessions', 'cookie-origin');
      assert.equal(listing.status, 200, listing.body);
      return ((JSON.parse(listing.body) as {sessionRequests?: {id: string}[]}).sessionRequests ?? []).some(r => r.id === asked.id);
    });
    const decided = await approve(asked.id, asked.claim);
    assert.ok(!(decided instanceof Error), String(decided));
    assert.equal((decided as {status: number}).status, 200, (decided as {body: string}).body);
    await waitFor('the restart completed', 60000, () => row(asked.id).state === 'completed');
    await settled('cx1', 2);
    const withBackend = await eight(asked.id);
    assert.ok(!withBackend.includes(502), `no route forwarded: ${withBackend.join()}`);

    // independent of server.py
    const forwarded = '/api/transcribe/config';
    const before = await send('GET', forwarded, 'bearer');
    assert.notEqual(before.status, 502, `server.py answers the forwarded route: ${before.body}`);
    await stopServer(python);
    assert.equal((await send('GET', forwarded, 'bearer')).status, 502, 'with server.py stopped, the forwarded route is a 502');
    assert.deepEqual(await eight(asked.id), withBackend, 'the eight routes answer the same with server.py stopped');
    // the other state mesh-web owns with the store: none of these is forwarded either
    for (const [method, target, auth, body] of [
      ['GET', '/api/sessions', 'cookie-origin', undefined], ['POST', '/api/event', 'cx1', '{}'],
      ['POST', '/api/organize', 'bearer', '{}'], ['POST', '/api/config/launch-options', 'cookie-origin', '{}'],
      ['GET', '/api/push/key', 'cookie-origin', undefined], ['GET', '/api/agent-mail/@self/inbox', 'cx1', undefined],
      ['GET', '/api/history', 'cookie-origin', undefined],
      ['POST', '/api/history/resume', 'cookie-origin', JSON.stringify({agent: 'codex', id: '00000000-0000-4000-8000-000000000000'})],
    ] as const) {
      const answer = await send(method, target, auth, body);
      assert.notEqual(answer.status, 502, `${method} ${target} is mesh-web's: ${answer.body}`);
    }
    const offline = await askAndClaim('cx2', {action: 'restart'});
    const run = await approve(offline.id, offline.claim);
    assert.ok(!(run instanceof Error), String(run));
    assert.equal((run as {status: number}).status, 200, (run as {body: string}).body);
    await waitFor('a restart run with server.py stopped', 60000, () => row(offline.id).state === 'completed');
    await settled('cx2', 2);
    // of every route server.py declares, only those it still binds behind the front are forwarded (502 now); the
    // logout-all, mesh-web's own, is sent without a credential (401): with one it would revoke the cookie used here
    assert.equal(await statusOf(where.port, Buffer.from(`POST /api/logout-all HTTP/1.1\r\nHost: ${HOST}\r\n`
      + 'Content-Length: 0\r\nConnection: close\r\n\r\n', 'latin1')), 401, 'the logout-all is answered by mesh-web');
    const unreachable: string[] = [];
    for (const [method, pattern, admission] of declaredRoutes()) {
      if (`${method} ${pattern}` === 'POST /api/logout-all') continue;
      const target = method === 'STATIC' ? '/static/i18n/en.json' : pattern.replace(/\{[^}]+\}/g, 'none-such');
      const auth = admission === 'session_token_only' ? 'cx1' : 'cookie-origin';
      const verb = method === 'STATIC' ? 'GET' : method;
      // an invalid body: a native route refuses it before any effect
      const status = await statusOf(where.port, http(verb, target, side.token, auth, ['GET', 'DELETE'].includes(verb) ? undefined : 'x'));
      if (status === 502) unreachable.push(`${method} ${pattern}`);
    }
    assert.deepEqual(unreachable.sort(), [...FORWARDED].sort(), 'mesh-web forwards these routes alone');
    backend = await startBackendPython(where);
    assert.deepEqual(openFiles(backend.pid!).filter(f => f.includes('session-requests')), [],
      'server.py started behind a running mesh-web opens nothing of the store');
    assert.equal((await send('GET', forwarded, 'bearer')).status, before.status, 'the forwarded route answers again');

    // the sign-in group on the pair: mesh-web signs in and out, server.py behind it follows the same cookie generation
    const raw = (method: string, target: string, extra: string, body = ''): Buffer =>
      Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\n`
        + `Connection: close\r\n\r\n${body}`, 'latin1');
    const onFront = (request: Buffer): Promise<Normal> => side.send(request);
    const field = (answer: Normal, name: string): string | undefined => answer.headers.find(([n]) => n === name)?.[1];
    const signIn = async (): Promise<string> => {
      const answer = await onFront(raw('POST', '/login', 'Content-Type: application/x-www-form-urlencoded\r\n',
        `token=${encodeURIComponent(side.token)}`));
      assert.equal(answer.status, 302, `the sign-in on mesh-web: ${answer.status} ${answer.body}`);
      assert.equal(field(answer, 'location'), '/');
      const cookie = /^mesh_auth=([0-9a-f]{64}); HttpOnly; Max-Age=2592000; Path=\/; SameSite=Strict$/
        .exec(field(answer, 'set-cookie') ?? '');
      assert.ok(cookie, `the cookie mesh-web sets: ${field(answer, 'set-cookie')}`);
      return cookie[1]!;
    };
    const byCookie = (cookie: string): string => `Cookie: mesh_auth=${cookie}\r\nOrigin: http://${HOST}\r\n`;
    /** The cookie's status on mesh-web (a native route), through it on server.py (a forwarded route) and on server.py's
     * own socket. */
    const accepted = async (cookie: string): Promise<number[]> => [
      (await onFront(raw('GET', '/api/sessions', byCookie(cookie)))).status,
      (await onFront(raw('GET', forwarded, byCookie(cookie)))).status,
      (await direct(socketPath, raw('GET', forwarded, byCookie(cookie)))).status,
    ];
    const refused = await onFront(raw('POST', '/login', 'Content-Type: application/x-www-form-urlencoded\r\n', 'token=nope'));
    assert.deepEqual([refused.status, field(refused, 'location'), field(refused, 'set-cookie')], [302, '/login?bad=1', undefined],
      'a wrong token is refused by mesh-web');
    const first = await signIn();
    assert.deepEqual(await accepted(first), [200, 200, 200], 'the cookie of a sign-in on mesh-web counts on both sides');
    const generation = path.join(where.confDir, 'cookie-generation');
    const was = Number(fs.readFileSync(generation, 'utf8'));
    const all = await onFront(raw('POST', '/api/logout-all', byCookie(first)));
    assert.equal(all.status, 200, all.body);
    assert.deepEqual(JSON.parse(all.body), {ok: true, generation: was + 1}, 'one raise of the generation');
    assert.equal(fs.readFileSync(generation, 'utf8'), `${was + 1}\n`);
    assert.deepEqual(await accepted(first), [401, 401, 401], 'the old cookie is refused by mesh-web and by server.py');
    const second = await signIn();
    assert.notEqual(second, first);
    assert.deepEqual(await accepted(second), [200, 200, 200], 'a new sign-in counts on both sides');
    const out = await onFront(raw('POST', '/api/logout', byCookie(second)));
    assert.equal(out.status, 200, out.body);
    assert.match(field(out, 'set-cookie') ?? '', /^mesh_auth=""; .*Max-Age=0/, 'this device signed out');
    assert.equal(fs.readFileSync(generation, 'utf8'), `${was + 1}\n`, 'a logout of one device raises nothing');
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- mesh-web output ---\n${side.output()}`, {cause: error});
  } finally {
    if (backend) await stopServer(backend).catch(() => undefined);
    await cleanup();
  }
});

test('behind a front that does not own the state, server.py owns the store and runs the session actions', {
  timeout: 600_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  const fixture = await pair('front-forward-', 'MESH_FRONT_FORWARD_WEB', false);
  const {side, database, settled, row, askAndClaim, approve, cleanup, backend} = fixture;
  try {
    assert.ok(openFiles(backend.pid!).includes(database), 'server.py holds the store open');
    assert.deepEqual(openFiles(side.child!.pid!).filter(f => f.includes('session-requests')), [],
      'the forwarding front opens nothing of the store');
    const asked = await askAndClaim('cx1', {action: 'restart'});
    const decided = await approve(asked.id, asked.claim);
    assert.ok(!(decided instanceof Error), String(decided));
    assert.equal((decided as {status: number}).status, 200, (decided as {body: string}).body);
    await waitFor('the restart completed', 60000, () => row(asked.id).state === 'completed');
    await settled('cx1', 2);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- front output ---\n${side.output()}`, {cause: error});
  } finally {
    await stopServer(backend).catch(() => undefined);
    await cleanup();
  }
});

test('MESH_FRONT_OWNS_STATE=1 without MESH_FRONT=1 is refused', async () => {
  const where = await scratchHome('front-owns-alone-');   // its own port and configuration directory
  try {
    const result = spawnSync(process.env.MESH_PYTHON || 'python3', ['server.py'], {cwd: REPO, encoding: 'utf8',
      timeout: 60_000, env: {...where.env, MESH_FRONT_OWNS_STATE: '1', MESH_FRONT: '0'}});
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /^session-mesh: refusing to start: MESH_FRONT_OWNS_STATE=1 needs MESH_FRONT=1$/m);
  } finally {
    removeScratch(where.scratch);
  }
});
