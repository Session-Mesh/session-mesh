// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The production composition of the session-request store's owner (ocaml/web/lifecycle/front_composition.ml): mesh-web's
// own body with the store's owner opted in (ocaml/web/lifecycle/test/front_production_web.exe), with no backend
// behind it, on a real native PTY host running fake Codex agents (tests/fake-codex-lib.ts).
//
// - The fourteen routes of the composition answer natively, each with its exact answer: the eight
//   /api/session-actions/* routes, POST /api/kill/{name}, /api/restore/discard, /api/new, /api/restore,
//   /api/restore/rebind and /api/adopt. A route left to a backend would answer 502 here, as GET /api/transcribe/config does.
// - The sign-in group answers natively too: a wrong token waits and is sent back to /login?bad=1, the right one sets the
//   cookie, which the composition then accepts, and POST /api/logout clears it.
// - A second process on the same configuration directory is refused with one line and exit status 75: the owner's
//   execution in flight stays `executing`, no file of the configuration directory changes, and the owner keeps
//   answering.
// - A request approved but not begun when the server died (the row written as the store's decision writes it) runs
//   at the next start: one agent started in all.
// - The server killed (SIGKILL) during an execution never leads to two agents on one conversation: killed while the
//   PTY host stops the agent, the request ends execution_unknown and nothing is started again; killed once the new
//   agent has started, the request ends completed (no error) or execution_unknown (the restart barrier's error),
//   with that one agent alone on its conversation either way. The account switches' fences (the recoverable case)
//   are killed and recovered on the same composition by tests/web-front-session-exec.test.ts and
//   tests/web-front-session-opencode.test.ts, whose server
//   (front_all_web.exe) calls it too.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {installFakeCodex, launchesIn} from './fake-codex-lib.ts';
import {freePort, removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HOST, Side, type Normal} from './web-front-sides-lib.ts';
import {sleep} from './web-front-lib.ts';

const PROBE = 'MESH_FRONT_PRODUCTION_WEB';
const REFUSED = /^session-mesh: refusing to start: another process owns the session-request store \(lock .*session-requests\.sqlite3\.lock is held\)$/m;
const NONCE = (c: string): string => c.repeat(32);
const SESSIONS = [
  {name: 'cx1', folder: '', nonce: NONCE('a')},
  {name: 'cx2', folder: 'stubborn', nonce: NONCE('d')},
];
const REQUEST = '/api/session-actions/@self/request';
const IN_FLIGHT = 'ffffffffffffffffffffffff';
const actions = (id: string, what: string): string => `/api/session-actions/${id}/${what}`;

function credentials(auth: string, token: string): string {
  const session = SESSIONS.find(s => s.name === auth);
  if (session) {
    const key = crypto.createHmac('sha256', token).update('session-mesh/session-token/v1').digest();
    const mac = crypto.createHmac('sha256', key).update(`ms1\0${session.name}\0${session.nonce}`).digest('hex');
    return `Authorization: MeshSession ms1.${session.name}.${session.nonce}.${mac}\r\n`;
  }
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie-origin': return `Cookie: mesh_auth=${cookie}\r\nOrigin: http://${HOST}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function http(method: string, target: string, token: string, auth: string, body?: string): Buffer {
  const payload = Buffer.from(body ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(auth, token)}` +
    (body === undefined ? '' : 'Content-Type: application/json\r\n') +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

/** A live (not zombie) process. */
function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return false; }
}

/** The live fake Codex processes holding the rollout of conversation ``sid`` open (/proc). */
function agentsOf(sid: string): number[] {
  const found: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || !alive(Number(entry))) continue;
    try { if (fs.readlinkSync(`/proc/${entry}/fd/3`).includes(sid)) found.push(Number(entry)); } catch { /* not ours */ }
  }
  return found;
}

test('the production composition owns the store, its routes and the approved requests, with no backend', {
  timeout: 600_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'front-production-bin-'));
  const {PATH, log} = installFakeCodex(bin);
  const where = await scratchHome('front-production-', {PATH, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined});
  const side = new Side('front', where, PROBE);
  const database = path.join(where.confDir, 'session-requests.sqlite3');
  const sids = new Map<string, string>();
  const launches = (session: string): string[][] => launchesIn(log).filter(l => l[2] === session);
  const agentPid = (session: string): number => Number(fs.readFileSync(`${log}.${session}`, 'utf8').trim());
  const send = (method: string, target: string, auth: string, body?: string): Promise<Normal> =>
    side.send(http(method, target, side.token, auth, body));
  type Row = {state: string; result_json: string | null};
  const row = (id: string): Row => {
    const db = new DatabaseSync(database, {readOnly: true});
    try {
      return db.prepare('SELECT state, result_json FROM session_requests WHERE id = ?').get(id) as Row;
    } finally { db.close(); }
  };
  /** Every file under the configuration directory: path, mode and the digest of its content. */
  const confFiles = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        const content = st.isFile() ? fs.readFileSync(full) : st.isSymbolicLink() ? fs.readlinkSync(full) : '';
        out.push(`${path.relative(where.confDir, full)} ${st.mode.toString(8)} ${crypto.createHash('sha256').update(content).digest('hex')}`);
        if (st.isDirectory()) walk(full);
      }
    };
    walk(where.confDir);
    return out;
  };
  /** The agent asks, the owner claims: the request id and its claim nonce. */
  const askAndClaim = async (session: string, body: object): Promise<{id: string; claim: string}> => {
    const asked = await send('POST', REQUEST, session, JSON.stringify(body));
    assert.equal(asked.status, 202, `${session} asks: ${asked.body}`);
    const id = (JSON.parse(asked.body) as {request: {id: string}}).request.id;
    const claimed = await send('POST', actions(id, 'claim'), 'cookie-origin', JSON.stringify({tab_nonce: NONCE('e')}));
    assert.equal(claimed.status, 200, `the claim: ${claimed.body}`);
    return {id, claim: (JSON.parse(claimed.body) as {claim_nonce: string}).claim_nonce};
  };
  /** The owner's approval, sent without waiting for its answer (the execution it starts may outlive the server). */
  const approve = (id: string, claim: string): Promise<Normal | Error> =>
    send('POST', actions(id, 'decision'), 'cookie-origin', JSON.stringify({approve: true, claim_nonce: claim}))
      .catch((error: unknown) => error as Error);
  /** ``session``'s agent started ``count`` times, alone on its conversation. */
  const settled = async (session: string, count: number): Promise<number> => {
    try {
      return await waitFor(`${session} started ${count} times, alone on its conversation`, 30000, () =>
        launches(session).length === count && agentsOf(sids.get(session)!).join() === String(agentPid(session)));
    } catch (error) {
      const observations = await Promise.allSettled([
        hostRequest(side.socket, {op: 'list_bound'}),
        Promise.resolve().then(() => {
          const db = new DatabaseSync(database, {readOnly: true});
          try {
            const profileRoot = path.join(where.home, '.codex');
            const profile = fs.statSync(profileRoot);
            return {requests: db.prepare('SELECT id, state, result_json FROM session_requests').all(),
              launches: launches(session), agents: agentsOf(sids.get(session)!),
              defaultProfile: {root: profileRoot, dev: profile.dev, ino: profile.ino},
              profileRegistry: fs.existsSync(path.join(where.confDir, 'backend-profiles.json')),
              helpers: [PROBE, 'MESH_PTYHOST_CMD', 'MESH_MESH_PLATFORM_CMD', 'MESH_MESH_HISTORY_CMD']
                .map(variable => {
                  const file = variable === PROBE ? nativeProbe(PROBE) : where.env[variable];
                  return {variable, file, exists: file ? fs.existsSync(file) : null};
                })};
          } finally { db.close(); }
        }),
      ]);
      console.error('restart deadline diagnostics:', JSON.stringify({session, count, conversation: sids.get(session),
        observations, server: side.output()}));
      throw error;
    }
  };
  const restartServer = async (): Promise<void> => {
    await side.startServer();
    side.token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
  };

  try {
    fs.chmodSync(where.home, 0o700);
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), crypto.randomBytes(32).toString('hex') + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    fs.mkdirSync(path.join(where.home, 'stubborn'), {mode: 0o700});
    fs.writeFileSync(path.join(where.home, 'stubborn', '.stubborn'), '');
    fs.writeFileSync(path.join(where.home, 'stubborn', '.hup-log'), '');
    await side.startHost();
    for (const {name, folder, nonce} of SESSIONS) {
      const reply = await hostRequest(side.socket, {op: 'new', name, cwd: path.join(where.home, folder), command: 'codex',
        env: {MESH_SESSION: name}, meta: {agent: 'codex', known_agent: 'codex', nonce}}) as Record<string, unknown>;
      assert.equal(reply.ok, true, JSON.stringify(reply));
    }
    await restartServer();
    const rollouts = path.join(where.home, '.codex', 'sessions', '2026', '11', '20');
    for (const {name} of SESSIONS) {
      await waitFor(`${name} listed with its conversation`, 30000, async () => {
        if (launches(name).length !== 1) return false;
        const sid = (fs.existsSync(rollouts) ? fs.readdirSync(rollouts) : [])
          .map(n => n.replace(/^rollout-2026-11-20T10-00-00-/, '').replace(/\.jsonl$/, ''))
          .find(id => ![...sids.values()].includes(id) && agentsOf(id).join() === String(agentPid(name)));
        if (!sid) return false;
        const control = await send('GET', `${REQUEST}?view=control`, name);
        if (control.status !== 200 || JSON.parse(control.body).control.state === null) return false;
        sids.set(name, sid);
        return true;
      });
    }
    // the registry names each conversation, as a hook of its agent would have reported it
    const entries: Record<string, unknown>[] = [];
    for (const {name, nonce} of SESSIONS)
      entries.push({session: {name, created: (await side.listed()).get(name), nonce}, agent: 'codex', id: sids.get(name),
        source: 'hook', evidence: 'hook:session-start', agent_started: null, observed_at: Date.now() / 1000,
        generation: 1, state: 'active', holds_open: false});
    const registry = path.join(where.confDir, 'session-identities.json');
    fs.writeFileSync(`${registry}.new`, JSON.stringify({version: 1, generation: 1, entries}), {mode: 0o600});
    fs.renameSync(`${registry}.new`, registry);

    // every route of the composition answers natively; a route left to a backend answers 502 with none behind
    const forwarded = await send('GET', '/api/transcribe/config', 'bearer');
    assert.equal(forwarded.status, 502, `a forwarded route: ${forwarded.status} ${forwarded.body}`);
    // the sign-in group: mesh-web's, not forwarded
    {
      const form = (body: string): Buffer => Buffer.from(`POST /login HTTP/1.1\r\nHost: ${HOST}\r\n`
        + `Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`
        + 'Connection: close\r\n\r\n' + body, 'latin1');
      const field = (answer: Normal, name: string): string | undefined => answer.headers.find(([n]) => n === name)?.[1];
      const started = Date.now();
      const wrong = await side.send(form('token=nope'));
      assert.deepEqual([wrong.status, field(wrong, 'location'), field(wrong, 'set-cookie')], [302, '/login?bad=1', undefined]);
      assert.ok(Date.now() - started >= 900, 'a refused token waits a second');
      const signedIn = await side.send(form(`token=${side.token}`));
      assert.equal(signedIn.status, 302, signedIn.body);
      const cookie = crypto.createHmac('sha256', side.token).update('session-mesh').digest('hex');
      assert.equal(field(signedIn, 'set-cookie'), `mesh_auth=${cookie}; HttpOnly; Max-Age=2592000; Path=/; SameSite=Strict`);
      assert.equal((await send('GET', '/login', 'bearer')).status, 200, 'the sign-in page');
      const out = await send('POST', '/api/logout', 'cookie-origin');
      assert.deepEqual([out.status, out.body], [200, '{"ok": true}'], 'the logout of this device');
      assert.match(field(out, 'set-cookie') ?? '', /^mesh_auth=""; .*Max-Age=0/, 'the cookie cleared');
    }
    const accounts = await send('GET', '/api/session-actions/@self/accounts', 'cx1');
    assert.equal(accounts.status, 200, accounts.body);
    const control = await send('GET', `${REQUEST}?view=control`, 'cx1');
    assert.equal(control.status, 200, control.body);
    const denied = await askAndClaim('cx1', {action: 'restart'});
    const status = await send('GET', `/api/session-actions/operator/switch/${denied.id}`, 'cookie-origin');
    assert.equal(status.status, 404, `the switch status of a request that is not a switch: ${status.body}`);
    const rejected = await send('POST', actions(denied.id, 'decision'), 'cookie-origin',
      JSON.stringify({approve: false, claim_nonce: denied.claim}));
    assert.equal(rejected.status, 200, rejected.body);
    assert.equal((JSON.parse(rejected.body) as {request: {state: string}}).request.state, 'rejected');
    // the routes left: each answers its own refusal (a forwarded one would be 502)
    const native: [string, string, string, string, number, string][] = [
      ['POST', '/api/kill/nobody', 'bearer', '{}', 400, 'created required'],
      ['POST', '/api/restore/discard', 'bearer', '{}', 400, 'names: a list of at most 50 session names'],
      ['POST', '/api/new', 'bearer', '[]', 400, 'JSON object expected'],
      ['POST', actions('nobody', 'recover-fence'), 'bearer', '{"action":"release_fence"}', 404, 'No recoverable fence evidence'],
      ['POST', '/api/session-actions/operator/switch', 'cookie-origin', '{}', 400, 'Invalid switch selection'],
      ['POST', '/api/restore', 'bearer', '{}', 400, 'names: a list of at most 50 session names'],
      ['POST', '/api/restore/rebind', 'cookie-origin', '{}', 400, 'Invalid request'],
      ['POST', '/api/adopt', 'bearer', '{}', 400, 'Integer pid expected'],
    ];
    for (const [method, target, auth, body, code, text] of native) {
      const answer = await send(method, target, auth, body);
      assert.deepEqual([answer.status, answer.body], [code, text], `${method} ${target}`);
    }
    assert.equal(launches('cx1').length, 1, 'nothing was launched by the refusals');

    // a second owner of the same configuration directory is refused before it touches the store: the owner's execution
    // in flight is left alone and no file of the configuration directory changes
    {
      const db = new DatabaseSync(database);
      try {
        db.prepare("INSERT INTO session_requests (id, action, source_json, state, created_at) VALUES (?, 'restart', '{}', 'executing', ?)")
          .run(IN_FLIGHT, Date.now() / 1000);
      } finally { db.close(); }
    }
    const files = confFiles();
    const second = spawn(nativeProbe(PROBE), [path.join(REPO, 'static')],
      {env: {...where.env, MESH_PORT: String(await freePort())}, stdio: ['ignore', 'pipe', 'pipe']}) as ChildProcess;
    let output = '';
    second.stdout!.on('data', chunk => { output += chunk; });
    second.stderr!.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => second.kill('SIGKILL'), 60_000);
    const [code, signal] = await new Promise<[number | null, string | null]>(resolve =>
      second.on('close', (c, s) => resolve([c, s])));
    clearTimeout(timer);
    assert.deepEqual([code, signal], [75, null], `the second owner exits 75 by itself:\n${output}`);
    assert.match(output.trim(), new RegExp(REFUSED.source), 'one line, and nothing else (no banner)');
    // compared before this test reads the store itself (a reader updates SQLite's -shm index)
    assert.deepEqual(confFiles(), files, 'the refused process changed no file of the configuration directory');
    assert.equal(row(IN_FLIGHT).state, 'executing', "the owner's execution in flight is left alone");
    assert.equal((await send('GET', `${REQUEST}?view=control`, 'cx1')).status, 200, 'the owner still answers');

    // approved but not begun when the server died: run once at the next start (one agent start in all)
    const pending = await askAndClaim('cx1', {action: 'restart'});
    await side.killServer();
    {
      const db = new DatabaseSync(database);
      try {
        // the store's decision statement for an approval of a restart (sessionrequests.py, Requests.decide)
        db.prepare('UPDATE session_requests SET state = ?, decision = ?, decided_claim_nonce = ?, terminal_at = ?, ' +
          'approved_options_json = ?, approved_options_revision = ? WHERE id = ?')
          .run('approved', 1, pending.claim, null, null, null, pending.id);
      } finally { db.close(); }
    }
    assert.equal(launches('cx1').length, 1, 'nothing ran while the server was down');
    await restartServer();
    await settled('cx1', 2);
    await waitFor('the approved restart completed', 30000, () => row(pending.id).state === 'completed');
    assert.match(launches('cx1')[1]![3]!, new RegExp(`^resume ${sids.get('cx1')}`), 'the restart resumed the conversation');
    await sleep(3000);
    assert.equal(launches('cx1').length, 2, 'the approved request started one agent in all');
    assert.equal(agentsOf(sids.get('cx1')!).length, 1, 'one agent on the conversation');
    assert.equal(row(IN_FLIGHT).state, 'execution_unknown', 'the restart barrier settled the execution left in flight');

    // killed while the PTY host stops the agent: execution_unknown, nothing started again
    const stubborn = await askAndClaim('cx2', {action: 'restart'});
    const stubbornPid = agentPid('cx2');
    const before = (await side.listed()).get('cx2');
    const decided = approve(stubborn.id, stubborn.claim);
    await waitFor('the stop of cx2\'s agent begun', 60000, () => {
      const file = `${log}.cx2.hup`;
      return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').includes(String(stubbornPid));
    });
    await side.killServer();
    await decided;
    await waitFor('the stop of cx2\'s agent finished', 30000, async () =>
      !alive(stubbornPid) && (await side.listed()).get('cx2') !== before);
    await restartServer();
    assert.equal(row(stubborn.id).state, 'execution_unknown');
    await sleep(3000);
    assert.equal(launches('cx2').length, 1, 'nothing started again');
    assert.deepEqual(agentsOf(sids.get('cx2')!), [], 'no agent on the stopped conversation');

    // killed once the new agent has started: either the server recorded the completion before it died, or the next
    // start's barrier made the execution unknown; in both, the one new agent is alone on its conversation and nothing
    // is started again
    const late = await askAndClaim('cx1', {action: 'restart'});
    const lateDecided = approve(late.id, late.claim);
    await waitFor('cx1\'s new agent started', 60000, () => launches('cx1').length === 3);
    await side.killServer();
    await lateDecided;
    await restartServer();
    const settledRow = row(late.id);
    if (settledRow.state === 'completed')
      assert.equal((JSON.parse(settledRow.result_json ?? '{}') as {error?: unknown}).error, undefined, 'a completion is no error');
    else
      assert.deepEqual([settledRow.state, JSON.parse(settledRow.result_json ?? 'null')],
        ['execution_unknown', {error: 'Execution result unknown after restart'}], 'an execution left unknown by the restart');
    await settled('cx1', 3);
    await sleep(3000);
    assert.equal(launches('cx1').length, 3, 'nothing started again');
    assert.equal(agentsOf(sids.get('cx1')!).length, 1, 'one agent on the conversation');
    for (const launch of launches('cx1')) assert.equal(launch[5], 'no', 'never two agents of cx1 at once');
  } catch (error) {
    if (error instanceof Error) error.message += `\n--- server output ---\n${side.output()}`;
    throw error;
  } finally {
    await side.stopServer().catch(() => undefined);
    await side.stopHost();
    await side.endSessions();
    removeScratch(where.scratch);
    fs.rmSync(bin, {recursive: true, force: true});
  }
});
