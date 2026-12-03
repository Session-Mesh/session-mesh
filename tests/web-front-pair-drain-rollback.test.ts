// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The rehearsal of docs/pair-cutover-runbook.md on a scratch configuration directory, a free port, a real native PTY
// host and fake Codex agents (tests/web-front-production-lib.ts); no installed unit is touched. The runbook's helper
// block ("# rehearsed: helpers") is run word for word through sh.
//
// - server.py on its own, with state: a pending session request, a push subscription, a History listing. A mesh-web
//   started beside it is refused (one line; status 75, or 1 before the pair installers). mesh_drain finds nothing in
//   flight; server.py stopped, mesh_lock_free says free.
// - The pair (mesh-web, server.py behind it with MESH_FRONT_OWNS_STATE=1): mesh-web serves the same pending request,
//   subscription and History listing; it runs that request, adds a subscription and keeps a new pending request.
// - An execution cut short: mesh_inflight empty, then a restart approved and SIGTERM to mesh-web while the PTY host
//   stops the agent. mesh-web exits by itself within a bound; mesh_drain 0 then lists the request executing; nothing is
//   launched afterwards.
// - The rollback: both stopped, mesh_lock_free free, server.py on its own started again. The cut request is
//   execution_unknown and mesh_unknown_since reports it; server.py reads what mesh-web wrote (the completed and the
//   pending request, both subscriptions with the device's choice, the History listing); nothing runs again.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {REPO, runServer, stopServer, type Scratch} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {agentsOf, alive, http, NONCE, production, REFUSED, REQUEST, actions} from './web-front-production-lib.ts';
import {exchange, parseResponse, sleep, startBackendPython} from './web-front-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {normalise, type Normal} from './web-front-sides-lib.ts';

/** The helper block of the runbook, as an operator pastes it. */
function helpers(): string {
  const text = fs.readFileSync(path.join(REPO, 'docs', 'pair-cutover-runbook.md'), 'utf8');
  const block = /```sh\n(# rehearsed: helpers\n[\s\S]*?)```/.exec(text);
  assert.ok(block, 'the runbook holds the rehearsed helper block');
  return block[1]!;
}

/** ``command`` run by sh after the runbook's helper block, on ``where``'s configuration directory. */
function runbook(where: Scratch, command: string): {status: number | null; out: string} {
  const result = spawnSync('sh', ['-c', `${helpers()}\n${command}`], {encoding: 'utf8', timeout: 120_000,
    env: {PATH: process.env.PATH, HOME: where.home, MESH_CONF_DIR: where.confDir, MESH_PORT: String(where.port)}});
  return {status: result.status, out: (result.stdout + result.stderr).trim()};
}

/** One request to whatever listens on ``where``'s port. */
async function say(where: Scratch, method: string, target: string, auth: string, body?: string): Promise<Normal> {
  const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
  const {data} = await exchange(where.port, http(method, target, token, auth, body), {first: 45_000, quiet: 8000});
  return normalise(parseResponse(data));
}

/** The exit status of a start refused on the store's lock: 75 (EX_TEMPFAIL) with the pair installers, which the units
 * do not restart on; 1 before them. Transitional: either is accepted until both are on main, then only 75. */
const REFUSED_STATUS = [75, 1];
const PAST = '019a0000-aaaa-bbbb-cccc-00000000d001';
const P256DH ='B'.repeat(87), AUTH = 'A'.repeat(22);
const ENDPOINT = (n: string): string => `https://fcm.googleapis.com/fcm/send/drain-rehearsal-${n}`;
const subscribe = (where: Scratch, n: string): Promise<Normal> => say(where, 'POST', '/api/push/subscribe', 'cookie-origin',
  JSON.stringify({subscription: {endpoint: ENDPOINT(n), keys: {p256dh: P256DH, auth: AUTH}}}));
/** The device's notification choice set: 200 when the server knows the subscription, 404 otherwise. */
const detail = (where: Scratch, n: string): Promise<Normal> => say(where, 'POST', '/api/push/detail', 'cookie-origin',
  JSON.stringify({endpoint: ENDPOINT(n), detail: true}));

/** The History listing (agent/id), once the index is built. */
async function historyOf(where: Scratch): Promise<string[]> {
  let listed: string[] = [], last = '';
  await waitFor('the History listing', 60_000, async () => {
    const answer = await say(where, 'GET', '/api/history', 'cookie-origin');
    assert.equal(answer.status, 200, answer.body);
    const parsed = JSON.parse(answer.body) as {indexing: boolean; sessions?: {agent: string; id: string}[]};
    listed = (parsed.sessions ?? []).map(s => `${s.agent}/${s.id}`).sort();
    last = answer.body.slice(0, 2000);
    return !parsed.indexing && listed.includes(`codex/${PAST}`);
  }).catch(error => { throw new Error(`${(error as Error).message}: ${last}`); });
  return listed;
}

/** The ids of the store's pending and claimed requests, as the listing's approval queue shows them. */
async function queued(where: Scratch): Promise<string[]> {
  const listing = await say(where, 'GET', '/api/sessions', 'cookie-origin');
  assert.equal(listing.status, 200, listing.body);
  return ((JSON.parse(listing.body) as {sessionRequests?: {id: string}[]}).sessionRequests ?? []).map(r => r.id).sort();
}

/** mesh-web alone on ``where``: its exit status and output, killed after 60 s. */
function meshWebAlone(where: Scratch): Promise<{code: number | null; output: string}> {
  return new Promise(resolve => {
    let output = '';
    const child = spawn(nativeProbe('MESH_WEB_CMD'), [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
    child.stdout!.on('data', c => { output += c; });
    child.stderr!.on('data', c => { output += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', code => { clearTimeout(timer); resolve({code, output}); });
  });
}

test('the runbook\'s drain, switch to the pair, an execution cut short, and the rollback', {
  timeout: 900_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  let standalone: ChildProcess | null = null, backend: ChildProcess | null = null;
  let before: {pending: string; history: string[]} | null = null;
  const fixture = await production('front-drain-', {probe: 'MESH_WEB_CMD', beforeServer: async where => {
    // server.py on its own, with state; a past Codex conversation for the History
    const rollout = path.join(where.home, '.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${PAST}.jsonl`);
    fs.mkdirSync(path.dirname(rollout), {recursive: true, mode: 0o700});
    fs.writeFileSync(rollout, [
      {type: 'session_meta', timestamp: '2026-10-01T10:00:00Z', payload: {id: PAST, cwd: where.home, cli_version: '0.1', source: 'cli'}},
      {type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: {type: 'user_message', message: 'rehearsal prompt'}},
    ].map(line => JSON.stringify(line) + '\n').join(''), {mode: 0o600});
    const started = await runServer(where);
    assert.equal(started.result.listened, true, started.result.output);
    standalone = started.child;
    try {
      assert.deepEqual(runbook(where, 'mesh_wait_port 5'), {status: 0, out: 'listening'});
      const asked = await say(where, 'POST', REQUEST, 'cx1', JSON.stringify({action: 'restart'}));
      assert.equal(asked.status, 202, `server.py takes the request: ${asked.body}`);
      const pending = (JSON.parse(asked.body) as {request: {id: string}}).request.id;
      const subscribed = await subscribe(where, 'a');
      assert.equal(subscribed.status, 200, subscribed.body);
      const history = await historyOf(where);
      assert.deepEqual(await queued(where), [pending]);
      // step 1: the lock held; a mesh-web beside it is refused with one line (REFUSED_STATUS)
      assert.deepEqual(runbook(where, 'mesh_lock_free'), {status: 1, out: 'held'});
      const refused = await meshWebAlone(where);
      assert.ok(REFUSED_STATUS.includes(refused.code!), `refused with status ${refused.code}: ${refused.output}`);
      assert.match(refused.output.trim(), REFUSED);
      // steps 3 and 4: drained, stopped, the lock free
      assert.deepEqual(runbook(where, 'mesh_drain 30'), {status: 0, out: 'drain: nothing approved or executing'});
      await stopServer(standalone);
      standalone = null;
      assert.deepEqual(runbook(where, 'mesh_lock_free'), {status: 0, out: 'free'});
      before = {pending, history};
    } finally {
      if (standalone) await stopServer(standalone);
    }
    // step 6: the pair, server.py behind first (mesh-web is started by the fixture)
    backend = await startBackendPython(where);
  }});
  const {where, side, log, sids, launches, agentPid, row, approve, settled, cleanup} = fixture;
  const hups = (pid: number): boolean => {
    const file = `${log}.cx2.hup`;
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').includes(String(pid));
  };
  try {
    const seeded = before!;
    // mesh-web serves what server.py wrote
    assert.deepEqual(runbook(where, 'mesh_wait_port 5'), {status: 0, out: 'listening'});
    assert.deepEqual(runbook(where, 'mesh_lock_free'), {status: 1, out: 'held'});
    assert.deepEqual(runbook(where, 'mesh_unknown_since 0'), {status: 0, out: ''});
    assert.deepEqual(await queued(where), [seeded.pending], 'mesh-web lists the request server.py stored');
    assert.equal((await detail(where, 'a')).status, 200, 'mesh-web knows the subscription server.py stored');
    assert.deepEqual(await historyOf(where), seeded.history, 'mesh-web lists the same History');

    // mesh-web writes: the request server.py stored, claimed, approved and run; a subscription; a new pending request
    const claimed = await say(where, 'POST', actions(seeded.pending, 'claim'), 'cookie-origin', JSON.stringify({tab_nonce: NONCE('e')}));
    assert.equal(claimed.status, 200, claimed.body);
    const ran = await approve(seeded.pending, (JSON.parse(claimed.body) as {claim_nonce: string}).claim_nonce);
    assert.ok(!(ran instanceof Error), String(ran));
    assert.equal((ran as Normal).status, 200, (ran as Normal).body);
    await waitFor('the restart completed', 60_000, () => row(seeded.pending).state === 'completed');
    await settled('cx1', 2);
    assert.equal((await subscribe(where, 'b')).status, 200);
    const later = await say(where, 'POST', REQUEST, 'cx1', JSON.stringify({action: 'restart'}));
    assert.equal(later.status, 202, later.body);
    const laterId = (JSON.parse(later.body) as {request: {id: string}}).request.id;
    assert.deepEqual(runbook(where, 'mesh_inflight'), {status: 0, out: ''}, 'nothing approved or executing');

    // an execution cut short: SIGTERM while the PTY host stops cx2's agent (it ignores SIGHUP)
    const cutClaim = await say(where, 'POST', REQUEST, 'cx2', JSON.stringify({action: 'restart'}));
    assert.equal(cutClaim.status, 202, cutClaim.body);
    const cut = (JSON.parse(cutClaim.body) as {request: {id: string}}).request.id;
    const cutClaimed = await say(where, 'POST', actions(cut, 'claim'), 'cookie-origin', JSON.stringify({tab_nonce: NONCE('f')}));
    assert.equal(cutClaimed.status, 200, cutClaimed.body);
    const cutPid = agentPid('cx2');
    const cutDecided = approve(cut, (JSON.parse(cutClaimed.body) as {claim_nonce: string}).claim_nonce);
    await waitFor('the stop of cx2\'s agent begun', 60_000, () => hups(cutPid));
    const t0 = Math.floor(Date.now() / 1000);
    const server = side.child!;
    const began = performance.now();
    const exited = new Promise<number | null>(resolve => server.on('close', code => resolve(code)));
    server.kill('SIGTERM');
    const code = await exited;
    side.server = null;
    await cutDecided;
    assert.equal(code, 0, side.output());
    assert.ok(performance.now() - began < 15_000, 'mesh-web exits within the stop bound');
    assert.equal(row(cut).state, 'executing', 'the cut execution stays executing until the next owner opens the store');
    // what a drain that ran out of time lists
    const drained = runbook(where, 'mesh_drain 0');
    assert.equal(drained.status, 1, drained.out);
    assert.equal(drained.out, `drain: timed out; still approved or executing:\n${cut} restart executing`);
    await stopServer(backend!);
    backend = null;

    // the rollback: the lock free, server.py on its own
    assert.deepEqual(runbook(where, 'mesh_lock_free'), {status: 0, out: 'free'});
    await waitFor('the stubborn agent stopped by the PTY host', 30_000, () => !alive(cutPid));
    const again = await runServer(where);
    assert.equal(again.result.listened, true, again.result.output);
    standalone = again.child;
    assert.deepEqual(runbook(where, 'mesh_wait_port 5'), {status: 0, out: 'listening'});
    assert.deepEqual(runbook(where, 'mesh_lock_free'), {status: 1, out: 'held'});
    assert.equal(row(cut).state, 'execution_unknown');
    assert.deepEqual(runbook(where, `mesh_unknown_since ${t0}`), {status: 0, out: `${cut} restart`});
    assert.equal(row(seeded.pending).state, 'completed');
    assert.deepEqual(await queued(where), [laterId], 'server.py lists the request mesh-web stored');
    for (const n of ['a', 'b']) assert.equal((await detail(where, n)).status, 200, `server.py knows subscription ${n}`);
    const push = JSON.parse(fs.readFileSync(path.join(where.confDir, 'push.json'), 'utf8')) as {endpoint: string; detail?: boolean}[];
    assert.deepEqual(push.map(s => [s.endpoint, s.detail]).sort(), [[ENDPOINT('a'), true], [ENDPOINT('b'), true]]);
    assert.deepEqual(await historyOf(where), seeded.history, 'server.py lists the same History');
    await sleep(3000);
    assert.equal(launches('cx2').length, 1, 'the cut restart never launched cx2 again');
    assert.deepEqual(agentsOf(sids.get('cx2')!), [], 'no agent on the stopped conversation');
    assert.equal(launches('cx1').length, 2, 'nothing ran again on cx1');
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- mesh-web output ---\n${side.output()}`, {cause: error});
  } finally {
    if (standalone) await stopServer(standalone).catch(() => undefined);
    if (backend) await stopServer(backend).catch(() => undefined);
    await cleanup();
  }
});
