// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The owner's decision on an agent's request (POST /api/session-actions/{id}/decision) and the fence recovery
// (POST /api/session-actions/{id}/recover-fence) answered by the front against mesh-web itself (MESH_WEB_CMD): an approval runs the
// action (ocaml/web/lifecycle/session_action_effects.ml and session_relaunch.ml: the restart in the agent's terminal,
// a settings change, a new session), with the launch owner of POST /api/new. The front is the test server with every
// native group (ocaml/web/lifecycle/test/front_all_web.exe), with no backend behind it.
//
// Each side has its own home, configuration directory, request store and real native PTY host running the same
// sessions: two fake Codex agents holding their rollouts open (the second, in a folder holding .stubborn, ignores
// SIGHUP), a Claude session whose agent is not running, and a shell. Both get the same requests in the same order,
// and every answer must be equal byte for byte, but for the headers each server writes for itself and for what
// differs by side: the request ids and claim nonces each store draws, the times (of the request, its lease and the
// sessions' incarnations), the home folder and the conversation ids each fake drew. The fakes' launch logs are then
// compared: the same launches, a resume of the same conversation, never two agents on one conversation.
//
// An agent that is its terminal's program is replaced by a new session (kill_if, then the resume once the source is
// gone). Then, on each side: the web server killed (SIGKILL) once the PTY host has begun stopping the stubborn agent,
// and started again: once the host has finished that stop, the request is no longer the session's own (a new
// incarnation), the owner's decision reads it as execution_unknown (the store's restart barrier) and nothing is
// started a second time. Last, the
// account switches (session_switch_effects.ml): with legacy aliases (one completed, one killed during its stop, whose
// marker then refuses the next), then with native profiles (a target linked out of its folder, undone; one
// completed; one killed while fenced, then its fence released by recover-fence). The source account's credentials
// and the server's ambient API keys never reach the switched agent or its target folder.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {installFakeCodex, launchesIn} from './fake-codex-lib.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HOST, Side, type Normal} from './web-front-sides-lib.ts';
import {sleep} from './web-front-lib.ts';

const PLATFORM = process.env.MESH_MESH_PLATFORM_CMD
  || path.join(REPO, 'ocaml', '_build', 'default', 'platform', 'cli', 'mesh_platform_main.exe');
const NONCE = (c: string): string => c.repeat(32);
const SESSIONS: {name: string; command: string | null; folder: string; meta: Record<string, unknown>}[] = [
  {name: 'cx1', command: 'codex', folder: '', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('a')}},
  {name: 'cx2', command: 'codex', folder: 'stubborn', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('d')}},
  {name: 'cx3', command: 'exec codex', folder: '', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('f')}},
  {name: 'cx4', command: 'codex', folder: '', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('7')}},
  {name: 'cx5', command: 'codex', folder: 'stubborn', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('8')}},
  {name: 'cx6', command: 'codex', folder: 'stubborn', meta: {agent: 'codex', known_agent: 'codex', nonce: NONCE('9')}},
  {name: 'cl1', command: null, folder: '', meta: {agent: 'claude', known_agent: 'claude', nonce: NONCE('b')}},
  {name: 'shell1', command: null, folder: '', meta: {agent: null, known_agent: null, nonce: NONCE('c')}},
];
const REQUEST = '/api/session-actions/@self/request';
const actions = (id: string, what: string): string => `/api/session-actions/${id}/${what}`;

function sessionToken(master: string, name: string, n: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0${name}\0${n}`).digest('hex');
  return `ms1.${name}.${n}.${mac}`;
}

function credentials(auth: string, token: string): string {
  const session = SESSIONS.find(s => s.name === auth);
  if (session) return `Authorization: MeshSession ${sessionToken(token, session.name, session.meta.nonce as string)}\r\n`;
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'none': return '';
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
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

type Fixture = {side: Side; bin: string; log: string; sids: Map<string, string>; ids: string[]};

/** What differs by side, replaced by a name in the raw text: the rest is compared byte for byte. */
function mask(f: Fixture, answer: Normal): Normal {
  let body = answer.body.split(f.side.where.home).join('<home>');
  for (const [name, sid] of f.sids) body = body.split(sid).join(`<conversation ${name}>`);
  body = body.replace(/"id": "([A-Za-z0-9_-]{16,64})"/g, (_whole, id: string) => {
    if (!f.ids.includes(id)) f.ids.push(id);
    return '"id": "<request>"';
  });
  body = body.replace(/"claim_nonce": "[^"]*"/g, '"claim_nonce": "<claim>"');
  body = body.replace(/"(created_at|lease_expires_at|created)": (-?[0-9][0-9.eE+-]*)/g, (_whole, key: string, digits: string) => {
    assert.ok(Math.abs(Number(digits) - Date.now() / 1000) < 3600, `${f.side.label}: a time near now`);
    return `"${key}": "<time>"`;
  });
  const headers = answer.headers.filter(([name]) => name !== 'content-length');
  return {...answer, headers, body};
}

/** The live fake Codex processes holding the rollout of conversation ``sid`` open (/proc). */
function agentsOf(sid: string): number[] {
  const found: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') continue;
      if (fs.readlinkSync(`/proc/${entry}/fd/3`).includes(sid)) found.push(Number(entry));
    } catch { /* gone meanwhile, or not ours */ }
  }
  return found;
}

/** A live (not zombie) process. */
function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return false; }
}

/** A profile folder's entries (relative path, kind and mode), for comparing the carries. */
function tree(f: Fixture, folder: string): string[] {
  const root = path.join(f.side.where.home, '.agent-accounts', folder);
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      let rel = path.relative(root, full);
      for (const [session, sid] of f.sids) rel = rel.split(sid).join(`<conversation ${session}>`);
      out.push(`${rel} ${st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file'} ${(st.mode & 0o7777).toString(8)}`);
      if (st.isDirectory()) walk(full);
    }
  };
  walk(root);
  return out;
}

const fencePath = (f: Fixture, id: string): string =>
  path.join(f.side.where.confDir, 'switch-fences', `${crypto.createHash('sha256').update(id).digest('hex')}.json`);

test('the front decides and runs an agent\'s request as mesh-web does, on real PTY hosts', {
  timeout: 900_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  assert.ok(fs.existsSync(PLATFORM), `mesh-platform is required: ${PLATFORM}`);
  const fixtures: Fixture[] = [];
  for (const label of ['mesh-web', 'front']) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), `front-exec-bin-${label}-`));
    const {PATH, log} = installFakeCodex(bin, nativeProbe('MESH_OPERATOR_RESTART_TEST_AGENT'));
    const where = await scratchHome(`front-exec-${label}-`, {MESH_MESH_PLATFORM_CMD: PLATFORM, PATH,
      CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined,
      // ambient credentials of the server's environment, which a switched agent must not inherit
      OPENAI_API_KEY: 'sk-ambient', CODEX_API_KEY: 'ambient'});
    fixtures.push({side: new Side(label, where, label === 'mesh-web' ? 'MESH_WEB_CMD' : undefined), bin, log, sids: new Map(), ids: []});
  }
  const [web, front] = fixtures.map(f => f.side) as [Side, Side];
  let compared = 0;
  const statuses: [string, number][] = [];
  const states: [string, string][] = [];   // the request's state each decision answered
  const failures: string[] = [];
  /** One step on both sides; ``target`` and ``body`` may depend on the side (its request ids). */
  const both = async (name: string, method: string, target: string | ((f: Fixture) => string), auth: string,
    body?: string | ((f: Fixture) => string)): Promise<{raw: Normal[]; masked: Normal[]}> => {
    const raw: Normal[] = [], masked: Normal[] = [];
    for (const f of fixtures) {
      const answer = await f.side.send(http(method, typeof target === 'string' ? target : target(f), f.side.token, auth,
        typeof body === 'function' ? body(f) : body));
      raw.push(answer);
      masked.push(mask(f, answer));
    }
    compared += 1;
    statuses.push([name, masked[0]!.status]);
    const state = /^\{"request": \{.*"state": "([a-z_]+)"/.exec(masked[0]!.body)?.[1];
    if (state && /^(decide|the killed)/.test(name)) states.push([name, state]);
    if (process.env.REQ_DEBUG) console.log(name, JSON.stringify(masked[0]).slice(0, 900));
    try { assert.deepEqual(masked[1], masked[0]); } catch {
      if (process.env.REQ_DEBUG) console.log('DIFFERS', name, JSON.stringify(masked[1]).slice(0, 900));
      failures.push(`${name}:\n  mesh-web ${JSON.stringify(masked[0])}\n  front  ${JSON.stringify(masked[1])}`);
    }
    return {raw, masked};
  };
  const asked = new Map<string, string[]>();   // step name: the request id on each side
  const ask = async (name: string, session: string, body: object): Promise<void> => {
    const {raw} = await both(`ask ${name}`, 'POST', REQUEST, session, JSON.stringify(body));
    asked.set(name, raw.map(r => r.status === 202 ? (JSON.parse(r.body) as {request: {id: string}}).request.id : ''));
    return raw[0]!.status === 202;
  };
  const idOf = (name: string) => (f: Fixture): string => asked.get(name)![fixtures.indexOf(f)]!;
  const claims = new Map<string, string[]>();
  const claim = async (name: string): Promise<void> => {
    const {raw} = await both(`claim ${name}`, 'POST', f => actions(idOf(name)(f), 'claim'), 'cookie-origin',
      JSON.stringify({tab_nonce: NONCE('e')}));
    claims.set(name, raw.map(r => r.status === 200 ? (JSON.parse(r.body) as {claim_nonce: string}).claim_nonce : ''));
  };
  const decide = (step: string, name: string, decision: Record<string, unknown>, auth = 'cookie-origin') =>
    both(step, 'POST', f => actions(idOf(name)(f), 'decision'), auth,
      f => JSON.stringify({...decision, claim_nonce: claims.get(name)![fixtures.indexOf(f)]}));
  /** Asked, claimed and decided: the decision's answer (the outcome of the execution for an approval). */
  const run = async (name: string, session: string, body: object, decision: Record<string, unknown> = {approve: true}) => {
    if (!await ask(name, session, body)) return;
    await claim(name);
    return await decide(`decide ${name}`, name, decision);
  };
  /** The request each side's decision answered (state and result). */
  const outcome = (answer: {raw: Normal[]} | undefined): {state: string; result: Record<string, unknown>}[] =>
    answer!.raw.map(r => (JSON.parse(r.body) as {request: {state: string; result: Record<string, unknown>}}).request);
  // An approved decision waits for its action's result. Check it before waiting for a launch, so a failed
  // action reports its public error instead of hiding it behind a later settlement timeout.
  const completed = (step: string, answer: {raw: Normal[]} | undefined): void => {
    assert.ok(answer, `${step}: the request was not accepted`);
    for (const [i, request] of outcome(answer).entries()) {
      const f = fixtures[i]!;
      const error = typeof request.result?.error === 'string' ? request.result.error
        .replaceAll(f.side.where.home, '<home>').replaceAll(f.side.where.scratch, '<scratch>')
        .replace(/ms1\.[A-Za-z0-9._-]+/g, '<token>').slice(0, 200) : '';
      assert.equal(request.state, 'completed', `${f.side.label}: ${step}${error ? `: ${error}` : ''}`);
    }
  };
  /** The names of the API-key variables in a live process's environment. */
  const apiKeysOf = (pid: string): string[] => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    .map(e => e.split('=')[0]!).filter(k => k === 'OPENAI_API_KEY' || k === 'CODEX_API_KEY');
  const launches = (f: Fixture, session: string): string[][] => launchesIn(f.log).filter(l => l[2] === session);
  /** On each side, ``session``'s fake Codex started ``count`` times, alone on its conversation and listed with it. */
  const settled = async (session: string, count: (f: Fixture) => number): Promise<void> => {
    for (const f of fixtures) {
      const executable = fs.realpathSync(path.join(f.bin, 'real', 'codex'));
      await waitFor(`${f.side.label}: ${session} started ${count(f)} times and listed`, 20000, async () => {
        if (launches(f, session).length !== count(f)) return false;
        const sid = f.sids.get(session)!;
        const pid = Number(fs.readFileSync(`${f.log}.${session}`, 'utf8').trim());
        if (agentsOf(sid).join() !== String(pid)) return false;
        // The script logs its launch and opens fd 3 before exec. Wait for the final fake executable, so
        // the next action cannot observe the interpreter's argv changing underneath it.
        try { if (fs.realpathSync(`/proc/${pid}/exe`) !== executable) return false; }
        catch { return false; }   // the process disappeared or cannot yet be identified
        const control = await f.side.send(http('GET', `${REQUEST}?view=control`, f.side.token, session));
        return control.status === 200 && JSON.parse(control.body).control.state !== null;
      });
    }
  };
  /** The fakes' launches of ``session`` from the ``from``-th on, as compared between the sides. */
  const launchShape = (f: Fixture, session: string, from: number): string[][] =>
    launches(f, session).slice(from).map(([agent, home, name, args, token, overlap]) => [agent!,
      home!.split(f.side.where.home).join('<home>'), name!, args!.split(f.sids.get(session) ?? '\0').join('<conversation>'),
      token ? '<token>' : '', overlap!]);
  // A stop of an agent that ignores SIGHUP (in the folder stubborn) lasts the PTY host's grace (3 s at most, then
  // SIGKILL): the steps below are ordered by what the host has done, never by how long the servers take.
  const agentPid = (f: Fixture, session: string): number => Number(fs.readFileSync(`${f.log}.${session}`, 'utf8').trim());
  /** The host's stop of ``session``'s agent has begun: the agent's group got a SIGHUP (the fake's .hup-log). */
  const stopBegun = (f: Fixture, session: string): boolean => {
    const file = `${f.log}.${session}.hup`;
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').includes(String(agentPid(f, session)));
  };
  /** Each side's web server killed (SIGKILL) as soon as its host has begun stopping ``session``'s agent: the
   * server is gone in the middle of the stop, which the host finishes alone. */
  const killDuringStop = (session: string): Promise<unknown> => Promise.all(fixtures.map(async f => {
    await waitFor(`${f.side.label}: the stop of ${session}'s agent begun`, 60000, () => stopBegun(f, session));
    await f.side.killServer();
  }));
  const restart = async (f: Fixture): Promise<void> => {
    await f.side.startServer();
    if (f.side === front) front.token = web.token;
  };
  const incarnations = async (session: string): Promise<Map<Fixture, number | undefined>> =>
    new Map(await Promise.all(fixtures.map(async f => [f, (await f.side.listed()).get(session)] as const)));
  /** On each side, the host's stop of ``session``'s agent finished: the agent gone and the session a new incarnation
   * (so the request is no longer that session's own). */
  const stopFinished = async (session: string, before: Map<Fixture, number | undefined>, pids: Map<Fixture, number>) => {
    for (const f of fixtures) {
      const listed = async (): Promise<string> => JSON.stringify(await hostRequest(f.side.socket, {op: 'list'}));
      await waitFor(`${f.side.label}: the stop of ${session}'s agent finished`, 30000, async () =>
        !alive(pids.get(f)!) && (await f.side.listed()).get(session) !== before.get(f))
        .catch(async error => { throw new Error(`${(error as Error).message}: agent ${pids.get(f)} alive ${alive(pids.get(f)!)}, ` +
          `incarnation before ${before.get(f)}, hosts sessions ${await listed()}`); });
    }
  };
  const pidsOf = (session: string): Map<Fixture, number> => new Map(fixtures.map(f => [f, agentPid(f, session)]));

  try {
    for (const f of fixtures) {
      const side = f.side;
      fs.chmodSync(side.where.home, 0o700);
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(side.where.home, 'stubborn'), {mode: 0o700});
      fs.writeFileSync(path.join(side.where.home, 'stubborn', '.stubborn'), '');
      fs.writeFileSync(path.join(side.where.home, 'stubborn', '.hup-log'), '');
      const root = path.join(side.where.home, '.agent-accounts');
      fs.mkdirSync(path.join(root, 'work/.codex'), {recursive: true, mode: 0o700});
      fs.chmodSync(root, 0o700);
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), JSON.stringify({v: 1, accounts: [
        {id: 'work', label: 'Work', codex_home: path.join(root, 'work/.codex')}]}), {mode: 0o600});
      await side.startHost();
      for (const {name, command, folder, meta} of SESSIONS) {
        const reply = await hostRequest(side.socket, {op: 'new', name, cwd: path.join(side.where.home, folder), command,
          env: {MESH_SESSION: name}, meta}) as Record<string, unknown>;
        assert.equal(reply.ok, true, JSON.stringify(reply));
      }
    }
    // one token for both servers: the requests built for one side are the other's too
    web.writeToken();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), web.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await web.startServer();
    await front.startServer();
    front.token = web.token;
    // each fake Codex is listed with its conversation on each side
    for (const f of fixtures) {
      for (const session of ['cx1', 'cx2', 'cx3', 'cx4', 'cx5', 'cx6']) {
        await waitFor(`${f.side.label}: ${session} listed with its conversation`, 30000, async () => {
          const started = launches(f, session);
          if (started.length !== 1) return false;
          const rollouts = path.join(f.side.where.home, '.codex', 'sessions', '2026', '11', '20');
          const sid = (fs.existsSync(rollouts) ? fs.readdirSync(rollouts) : [])
            .map(n => n.replace(/^rollout-2026-11-20T10-00-00-/, '').replace(/\.jsonl$/, ''))
            .find(id => ![...f.sids.values()].includes(id) && agentsOf(id).length === 1
              && agentsOf(id)[0] === Number(fs.readFileSync(`${f.log}.${session}`, 'utf8').trim()));
          if (!sid) return false;
          const control = await f.side.send(http('GET', `${REQUEST}?view=control`, f.side.token, session));
          if (control.status !== 200 || JSON.parse(control.body).control.state === null) return false;
          f.sids.set(session, sid);
          return true;
        });
      }
    }
    const opSwitch = await front.send(http('POST', '/api/session-actions/operator/switch', front.token, 'cookie', '{}'));
    assert.deepEqual([opSwitch.status, opSwitch.body], [400, 'Invalid switch selection'],
      'the operator\'s switch answered natively (web-front-operator-switch.test.ts compares it)');

    // who may decide or recover: the owner only
    for (const auth of ['none', 'cx1', 'shell1', 'cookie', 'cookie-origin', 'bearer']) {
      await both(`decision auth ${auth}`, 'POST', actions('nobody', 'decision'), auth, '{"approve":false,"claim_nonce":"x"}');
      await both(`recover auth ${auth}`, 'POST', actions('nobody', 'recover-fence'), auth, '{"action":"release_fence"}');
    }
    // the decision's body
    for (const [name, body] of [['empty', ''], ['not json', '{"approve":'], ['array', '[]'], ['no claim', '{"approve":true}'],
      ['approve not a bool', '{"approve":1,"claim_nonce":"x"}'], ['claim not a string', '{"approve":true,"claim_nonce":1}'],
      ['revision not a string', '{"approve":true,"claim_nonce":"x","options_revision":1}'],
      ['extra field', '{"approve":true,"claim_nonce":"x","x":1}'], ['unknown request', '{"approve":true,"claim_nonce":"x"}']] as const)
      await both(`decision body ${name}`, 'POST', actions('nobody', 'decision'), 'bearer', body);

    // a restart of the Codex in its terminal: the same conversation resumed, never two agents on it
    const before = fixtures.map(f => launches(f, 'cx1').length);
    const after = (n: number) => (f: Fixture): number => before[fixtures.indexOf(f)]! + n;
    // the registry names cx1's conversation (as a hook of its agent would have reported it)
    for (const f of fixtures) {
      const file = path.join(f.side.where.confDir, 'session-identities.json');
      const entry = {session: {name: 'cx1', created: (await f.side.listed()).get('cx1'), nonce: NONCE('a')}, agent: 'codex',
        id: f.sids.get('cx1'), source: 'hook', evidence: 'hook:session-start', agent_started: null,
        observed_at: Date.now() / 1000, generation: 1, state: 'active', holds_open: false};
      fs.writeFileSync(`${file}.new`, JSON.stringify({version: 1, generation: 1, entries: [entry]}), {mode: 0o600});
      fs.renameSync(`${file}.new`, file);
    }
    completed('restart cx1', await run('restart cx1', 'cx1', {action: 'restart'}));
    await settled('cx1', after(1));
    // the front carried the conversation's holder to the incarnation the stop left (the listing keeps it since)
    const identities = JSON.parse(fs.readFileSync(path.join(front.where.confDir, 'session-identities.json'), 'utf8')) as {
      entries: {session: {name: string; created: number}; id: string}[]};
    const cx1Created = (await front.listed()).get('cx1');
    assert.ok(identities.entries.some(e => e.session.name === 'cx1' && e.session.created === cx1Created
      && e.id === fixtures[1]!.sids.get('cx1')), 'the holder of cx1\'s conversation is its new incarnation');
    await decide('decide restart cx1 again', 'restart cx1', {approve: true});
    completed('restart cx1 with a model', await run('restart cx1 with a model', 'cx1', {action: 'restart', model: 'gpt-5.1'}));
    await settled('cx1', after(2));
    completed('settings cx1', await run('settings cx1', 'cx1', {action: 'settings', effort: 'high'}));
    await settled('cx1', after(3));
    assert.deepEqual(launchShape(fixtures[1]!, 'cx1', before[1]!), launchShape(fixtures[0]!, 'cx1', before[0]!),
      'the launches of the restarts');
    for (const [, , , args, , overlap] of launchShape(fixtures[1]!, 'cx1', before[1]!)) {
      assert.match(args!, /^resume <conversation>/, 'each restart resumes the conversation');
      assert.equal(overlap, 'no', 'the stopped agent was gone before the new one started');
    }

    // a refused approval, a denial, a request whose agent is not running
    await ask('restart cx1, denied', 'cx1', {action: 'restart'});
    await claim('restart cx1, denied');
    await decide('decide restart cx1, denied', 'restart cx1, denied', {approve: false});
    await decide('approve after a denial', 'restart cx1, denied', {approve: true});
    await ask('restart cl1', 'cl1', {action: 'restart'});
    await claim('restart cl1');
    await decide('decide restart cl1', 'restart cl1', {approve: true});

    // a new session: the options revision the owner saw is required
    await ask('create codex', 'cl1', {action: 'create', preset: 'codex', name: 'made-by-agent'});
    await claim('create codex');
    await decide('decide create, no revision', 'create codex', {approve: true});
    const stale = await decide('decide create, stale revision', 'create codex', {approve: true, options_revision: 'stale'});
    const revision = (JSON.parse(stale.raw[0]!.body) as {revision: string}).revision;
    await decide('decide create', 'create codex', {approve: true, options_revision: revision});
    for (const f of fixtures)
      await waitFor(`${f.side.label}: made-by-agent started`, 20000, () => launches(f, 'made-by-agent').length === 1);
    assert.deepEqual(launchShape(fixtures[1]!, 'made-by-agent', 0).map(l => l.slice(0, 4)),
      launchShape(fixtures[0]!, 'made-by-agent', 0).map(l => l.slice(0, 4)), 'the new session\'s launch');

    // an agent that is its terminal's program cannot be stopped alone: the whole session is replaced by a new one,
    // which resumes the conversation once the source is gone
    await run('restart cx3', 'cx3', {action: 'restart'});
    for (const f of fixtures) {
      await waitFor(`${f.side.label}: cx3 replaced`, 30000, async () => {
        const names = [...(await f.side.listed()).keys()];
        const made = names.find(n => n.startsWith('cx3') && n !== 'cx3');
        if (names.includes('cx3') || !made || launches(f, made).length !== 1) return false;
        f.sids.set(made, f.sids.get('cx3')!);
        return agentsOf(f.sids.get('cx3')!).length === 1;
      });
    }
    const made = (f: Fixture): string => [...f.sids.keys()].find(n => n.startsWith('cx3') && n !== 'cx3')!;
    assert.equal(made(fixtures[1]!), made(fixtures[0]!), 'the same new session');
    assert.deepEqual(launchShape(fixtures[1]!, made(fixtures[1]!), 0), launchShape(fixtures[0]!, made(fixtures[0]!), 0),
      'the replacement\'s launch');
    assert.match(launchShape(fixtures[1]!, made(fixtures[1]!), 0)[0]![3]!, /^resume <conversation>/);

    // the fence recovery: an explicit release only, of a switch's own evidence
    await ask('switch cx1 to work', 'cx1', {action: 'switch_account', account: 'work'});
    for (const [name, body] of [['empty', '{}'], ['other action', '{"action":"resume"}'],
      ['extra field', '{"action":"release_fence","x":1}']] as const)
      await both(`recover body ${name}`, 'POST', f => actions(idOf('switch cx1 to work')(f), 'recover-fence'), 'bearer', body);
    const recover = (step: string, id: (f: Fixture) => string, body = '{"action":"release_fence"}') =>
      both(step, 'POST', f => actions(id(f), 'recover-fence'), 'bearer', body);
    await recover('recover, unknown request', () => 'nobody');
    await recover('recover, not a switch', idOf('restart cx1'));
    await recover('recover, an orphan without evidence', () => `sha256-${'0'.repeat(64)}`);
    await recover('recover, no evidence', idOf('switch cx1 to work'));
    const bound = new Map<Fixture, Record<string, unknown>>();
    for (const f of fixtures) {
      const rows = await hostRequest(f.side.socket, {op: 'list_bound'}) as Record<string, unknown>[];
      bound.set(f, rows.find(row => row.name === 'cx1')!);
      fs.mkdirSync(path.join(f.side.where.confDir, 'switch-fences'), {recursive: true, mode: 0o700});
    }
    const plant = (f: Fixture, evidence: unknown, checkpoint?: unknown): void => {
      const file = fencePath(f, idOf('switch cx1 to work')(f));
      fs.writeFileSync(file, typeof evidence === 'string' ? evidence : JSON.stringify(evidence), {mode: 0o600});
      if (checkpoint !== undefined)
        fs.writeFileSync(file.replace(/\.json$/, '.checkpoint'), JSON.stringify(checkpoint), {mode: 0o600});
    };
    const sourceCreated = async (f: Fixture): Promise<number> => (await f.side.listed()).get('cx1')!;
    for (const f of fixtures) plant(f, '{"name":');
    await recover('recover, unreadable evidence', idOf('switch cx1 to work'));
    for (const f of fixtures)
      plant(f, {name: 'cx2', created: await sourceCreated(f), creation_receipt: 'r', fence_id: 'f'});
    await recover('recover, another session\'s evidence', idOf('switch cx1 to work'));
    for (const f of fixtures)
      plant(f, {name: 'cx1', created: await sourceCreated(f), creation_receipt: 'not-this-terminal', fence_id: 'f'});
    await recover('recover, terminal not found', idOf('switch cx1 to work'));
    // an OpenCode checkpoint beside the evidence, without a transfer to read: neither repairs it nor releases the
    // fence (web-front-session-opencode.test.ts repairs a real one)
    for (const f of fixtures) {
      const created = await sourceCreated(f);
      plant(f, {name: 'cx1', created, creation_receipt: bound.get(f)!.creation_receipt, fence_id: 'f'},
        {fence_id: 'f', created: bound.get(f)!.created, transfer: {}});
    }
    await recover('recover, a checkpoint', idOf('switch cx1 to work'));
    await recover('abandon, a checkpoint', idOf('switch cx1 to work'), '{"action":"abandon_opencode_checkpoint"}');
    for (const f of fixtures) assert.ok(fs.existsSync(fencePath(f, idOf('switch cx1 to work')(f))), `${f.side.label}: the fence kept`);

    // the web server killed while it stops an agent that ignores SIGHUP, then started again: the request's outcome
    // is unknown, and nothing starts the agent a second time
    await ask('restart cx2', 'cx2', {action: 'restart'});
    await claim('restart cx2');
    const cx2Before = fixtures.map(f => launches(f, 'cx2').length);
    const cx2Created = await incarnations('cx2'), cx2Pids = pidsOf('cx2');
    const pending = fixtures.map(f => f.side.send(http('POST', actions(idOf('restart cx2')(f), 'decision'), f.side.token,
      'cookie-origin', JSON.stringify({approve: true, claim_nonce: claims.get('restart cx2')![fixtures.indexOf(f)]}))).catch(() => null));
    await killDuringStop('cx2');
    await Promise.all(pending);
    for (const f of fixtures) await restart(f);
    // once the stop is over, cx2 is a new incarnation, which the request is not of; the owner reads it unknown
    await stopFinished('cx2', cx2Created, cx2Pids);
    await both('the killed restart, read again', 'GET', f => `${REQUEST}?id=${idOf('restart cx2')(f)}`, 'cx2');
    await decide('the killed restart, decided again', 'restart cx2', {approve: true});
    await sleep(3000);
    for (const f of fixtures) {
      assert.equal(launches(f, 'cx2').length, cx2Before[fixtures.indexOf(f)], `${f.side.label}: cx2 not started again`);
      assert.ok(agentsOf(f.sids.get('cx2')!).length <= 1, `${f.side.label}: at most one agent on cx2's conversation`);
    }

    // an approved account switch with legacy aliases: the conversation carried to the alias's folder by the helper,
    // the agent restarted there, the migration marker removed
    for (const f of fixtures) {
      const file = fencePath(f, idOf('switch cx1 to work')(f));
      fs.rmSync(file.replace(/\.json$/, '.checkpoint'), {force: true});
      fs.rmSync(file, {force: true});
    }
    // the source account's credentials and configuration, which no carry may copy
    for (const f of fixtures) {
      fs.writeFileSync(path.join(f.side.where.home, '.codex', 'auth.json'), '{"token":"source"}', {mode: 0o600});
      fs.writeFileSync(path.join(f.side.where.home, '.codex', 'config.toml'), 'model = "source"\n', {mode: 0o600});
    }
    const cx1Switch = fixtures.map(f => launches(f, 'cx1').length);
    await claim('switch cx1 to work');
    await decide('decide switch cx1 to work', 'switch cx1 to work', {approve: true});
    await settled('cx1', f => cx1Switch[fixtures.indexOf(f)]! + 1);
    assert.deepEqual(launchShape(fixtures[1]!, 'cx1', cx1Switch[1]!), launchShape(fixtures[0]!, 'cx1', cx1Switch[0]!),
      'the switched agent\'s launch');
    assert.match(launchShape(fixtures[1]!, 'cx1', cx1Switch[1]!)[0]![1]!, /\/\.agent-accounts\/work\/\.codex$/);
    assert.deepEqual(tree(fixtures[1]!, 'work/.codex'), tree(fixtures[0]!, 'work/.codex'), 'the alias folder after the carry');
    for (const f of fixtures) {
      assert.ok(!fs.existsSync(path.join(f.side.where.confDir, '.backend-profiles.legacy-switch')), `${f.side.label}: no marker left`);
      assert.deepEqual(apiKeysOf(fs.readFileSync(`${f.log}.cx1`, 'utf8').trim()), [],
        `${f.side.label}: the switched agent has no ambient API key`);
    }

    // The operator route restarts the bound foreground agent after its account switch,
    // with the observed model and reasoning effort already applied to the live launch.
    const operatorRestart = '/api/session-actions/operator/restart';
    const operatorBefore = fixtures.map(f => launches(f, 'cx1').length);
    for (const f of fixtures) {
      const readRow = async () => {
        const rows = await hostRequest(f.side.socket, {op: 'list'}) as {name: string; created: number; pid: number}[];
        return rows.find(row => row.name === 'cx1')!;
      };
      const row = await readRow();
      const observed = await f.side.send(http('GET', '/api/sessions', f.side.token, 'cookie-origin'));
      assert.equal(observed.status, 200);
      const inventory = JSON.parse(observed.body).mesh as {
        id: string; created: number; restart_capable?: boolean;
        agent?: {pid: number; session_id: string; foreground: boolean; argv: string[]};
      }[];
      const entry = inventory.find(session => session.id === 'cx1')!;
      assert.equal(entry.restart_capable, true, 'the browser can offer Restart from the real inventory');
      assert.equal(entry.created, row.created);
      assert.equal(entry.agent?.foreground, true);
      assert.equal(entry.agent?.pid, agentPid(f, 'cx1'));
      assert.equal(entry.agent?.session_id, f.sids.get('cx1'));
      assert.ok(entry.agent?.argv.length);
      assert.equal(inventory.find(session => session.id === 'shell1')?.restart_capable, undefined);
      const selection = {id: 'cx1', created: entry.created, conversation: entry.agent!.session_id, pid: entry.agent!.pid};
      const post = (body: typeof selection, auth = 'cookie-origin') =>
        f.side.send(http('POST', operatorRestart, f.side.token, auth, JSON.stringify(body)));

      assert.equal((await post(selection, 'cx1')).status, 401, 'an agent token cannot issue an operator restart');
      assert.equal((await post({...selection, created: selection.created - 1})).status, 409);
      assert.equal((await post({...selection, conversation: 'different-conversation'})).status, 409);
      assert.equal((await post({...selection, pid: selection.pid + 1})).status, 409);
      assert.equal((await post({...selection, id: 'shell1', created: (await f.side.listed()).get('shell1')!})).status, 409);
      assert.ok(alive(selection.pid), 'refused selections leave the old agent alive');
      const replies = await Promise.all([post(selection), post(selection)]);
      assert.deepEqual(replies.map(r => r.status).sort(), [200, 409], JSON.stringify(replies));
      const completed = JSON.parse(replies.find(r => r.status === 200)!.body);
      assert.deepEqual(completed, {state: 'completed', result: {id: 'cx1'}});
      const replacement = await readRow();
      assert.equal(replacement.pid, row.pid, 'the same shell remains in the same PTY');
      assert.notEqual(replacement.created, row.created, 'a successful restart advances the incarnation');
      assert.ok(!alive(selection.pid), 'the old agent exited');
      const resumed = JSON.parse((await f.side.send(http('GET', '/api/sessions', f.side.token, 'cookie-origin'))).body).mesh
        .find((session: {id: string}) => session.id === 'cx1');
      assert.equal(resumed.agent.session_id, selection.conversation, 'completion confirms the resumed conversation');
      assert.equal(resumed.agent.foreground, true);
    }
    await settled('cx1', f => operatorBefore[fixtures.indexOf(f)]! + 1);
    for (const [i, f] of fixtures.entries()) {
      const [, home, , args, , overlap] = launchShape(f, 'cx1', operatorBefore[i]!)[0]!;
      assert.match(home!, /\/\.agent-accounts\/work\/\.codex$/);
      assert.match(args!, /^resume <conversation>/);
      assert.match(args!, /(?:-m|--model) gpt-5\.1/);
      assert.match(args!, /model_reasoning_effort=.*high/);
      assert.equal(overlap, 'no');
    }

    // a legacy switch whose server is killed while it stops an agent that ignores SIGHUP: execution_unknown, and
    // the migration marker it wrote stays, so the next legacy switch is refused before its stop
    const marker = (f: Fixture): string => path.join(f.side.where.confDir, '.backend-profiles.legacy-switch');
    await ask('switch cx6 to work', 'cx6', {action: 'switch_account', account: 'work'});
    await claim('switch cx6 to work');
    const cx6Created = await incarnations('cx6'), cx6Pids = pidsOf('cx6');
    const legacySwitching = fixtures.map(f => f.side.send(http('POST', actions(idOf('switch cx6 to work')(f), 'decision'),
      f.side.token, 'cookie-origin', JSON.stringify({approve: true,
        claim_nonce: claims.get('switch cx6 to work')![fixtures.indexOf(f)]}))).catch(() => null));
    // the marker is written before the stop begins
    await killDuringStop('cx6');
    await Promise.all(legacySwitching);
    for (const f of fixtures) await restart(f);
    await stopFinished('cx6', cx6Created, cx6Pids);
    await both('the killed legacy switch, read again', 'GET', f => `${REQUEST}?id=${idOf('switch cx6 to work')(f)}`, 'cx6');
    await decide('the killed legacy switch, decided again', 'switch cx6 to work', {approve: true});
    for (const f of fixtures) {
      const left = JSON.parse(fs.readFileSync(marker(f), 'utf8')) as Record<string, unknown>;
      assert.deepEqual(Object.keys(left), ['version', 'request_id', 'name', 'created'], `${f.side.label}: the marker's fields`);
      assert.deepEqual([left.version, left.request_id, left.name], [1, idOf('switch cx6 to work')(f), 'cx6'],
        `${f.side.label}: the marker names the killed switch`);
    }
    const cx4Busy = fixtures.map(f => launches(f, 'cx4').length);
    const cx4Pid = fixtures.map(f => fs.readFileSync(`${f.log}.cx4`, 'utf8').trim());
    const busy = await run('switch cx4 to work, a marker left', 'cx4', {action: 'switch_account', account: 'work'});
    for (const o of outcome(busy))
      assert.deepEqual([o.state, o.result], ['failed', {error: 'Account migration or switch is busy; nothing was stopped'}]);
    for (const f of fixtures) {
      const i = fixtures.indexOf(f);
      assert.equal(fs.readFileSync(`${f.log}.cx4`, 'utf8').trim(), cx4Pid[i], `${f.side.label}: cx4 not stopped`);
      assert.equal(launches(f, 'cx4').length, cx4Busy[i], `${f.side.label}: nothing started`);
      fs.rmSync(marker(f));
    }

    // native profiles: the switch binds the foreground agent, takes the terminal's input fence, carries the
    // conversation between the profiles' folders, starts the agent under the target and releases the fence
    for (const f of fixtures) {
      const root = path.join(f.side.where.home, '.agent-accounts');
      for (const folder of ['work/state', 'travel/.codex', 'travel/state'])
        fs.mkdirSync(path.join(root, folder), {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(f.side.where.confDir, 'backend-profiles.json'), JSON.stringify({version: 1, profiles: [
        {backend: 'codex', id: 'work', label: 'Work', enabled: true,
          roots: {config: path.join(root, 'work/.codex'), state: path.join(root, 'work/state')}},
        {backend: 'codex', id: 'travel', label: 'Travel', enabled: true,
          roots: {config: path.join(root, 'travel/.codex'), state: path.join(root, 'travel/state')}}]}), {mode: 0o600});
    }
    // a target profile whose sessions folder is a link out of it: the carry refuses it after the stop (unsafe_entry),
    // nothing is written through the link, and the switch is undone: the conversation resumed once under the source
    for (const f of fixtures) {
      const root = path.join(f.side.where.home, '.agent-accounts');
      const outside = path.join(f.side.where.home, 'outside');
      fs.mkdirSync(outside, {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(root, 'trap/.codex'), {recursive: true, mode: 0o700});
      fs.mkdirSync(path.join(root, 'trap/state'), {recursive: true, mode: 0o700});
      fs.symlinkSync(outside, path.join(root, 'trap/.codex/sessions'));
      const profiles = JSON.parse(fs.readFileSync(path.join(f.side.where.confDir, 'backend-profiles.json'), 'utf8'));
      profiles.profiles.push({backend: 'codex', id: 'trap', label: 'Trap', enabled: true,
        roots: {config: path.join(root, 'trap/.codex'), state: path.join(root, 'trap/state')}});
      fs.writeFileSync(path.join(f.side.where.confDir, 'backend-profiles.json'), JSON.stringify(profiles), {mode: 0o600});
    }
    const cx4Trap = fixtures.map(f => launches(f, 'cx4').length);
    const trapped = await run('switch cx4 to trap', 'cx4', {action: 'switch_account', account: 'trap'});
    for (const o of outcome(trapped)) {
      assert.equal(o.state, 'failed');
      assert.equal(o.result.code, 'unsafe_entry');
      assert.equal(o.result.rolled_back, true);
      assert.deepEqual([o.result.target_copy_remains, o.result.target_copy_uncertain], [false, false]);
    }
    await settled('cx4', f => cx4Trap[fixtures.indexOf(f)]! + 1);
    assert.deepEqual(launchShape(fixtures[1]!, 'cx4', cx4Trap[1]!), launchShape(fixtures[0]!, 'cx4', cx4Trap[0]!),
      'the undone switch\'s launch');
    assert.match(launchShape(fixtures[1]!, 'cx4', cx4Trap[1]!)[0]![1]!, /\/\.codex$/, 'resumed under the source account');
    for (const f of fixtures) {
      assert.deepEqual(fs.readdirSync(path.join(f.side.where.home, 'outside')), [], `${f.side.label}: nothing written through the link`);
      assert.ok(!fs.existsSync(fencePath(f, idOf('switch cx4 to trap')(f))), `${f.side.label}: no fence evidence left`);
    }
    const cx4Switch = fixtures.map(f => launches(f, 'cx4').length);
    await run('switch cx4 to travel', 'cx4', {action: 'switch_account', account: 'travel'});
    await settled('cx4', f => cx4Switch[fixtures.indexOf(f)]! + 1);
    assert.deepEqual(launchShape(fixtures[1]!, 'cx4', cx4Switch[1]!), launchShape(fixtures[0]!, 'cx4', cx4Switch[0]!),
      'the natively switched agent\'s launch');
    assert.deepEqual(tree(fixtures[1]!, 'travel/.codex'), tree(fixtures[0]!, 'travel/.codex'), 'the target profile after the carry');
    // only the conversation's transcript and the carry's lock, private (0600 files, 0700 folders), no link: nothing of
    // the source account's credentials or configuration under the target
    for (const [folder, session] of [['work/.codex', 'cx1'], ['travel/.codex', 'cx4']] as const)
      assert.deepEqual(tree(fixtures[1]!, folder), ['.mesh-carry.lock file 600', 'sessions dir 700', 'sessions/2026 dir 700',
        'sessions/2026/11 dir 700', 'sessions/2026/11/20 dir 700',
        `sessions/2026/11/20/rollout-2026-11-20T10-00-00-<conversation ${session}>.jsonl file 600`], `the carry into ${folder}`);
    for (const f of fixtures) {
      assert.deepEqual(apiKeysOf(fs.readFileSync(`${f.log}.cx4`, 'utf8').trim()), [],
        `${f.side.label}: the natively switched agent has no ambient API key`);
      assert.ok(!fs.existsSync(fencePath(f, idOf('switch cx4 to travel')(f))), `${f.side.label}: the fence evidence forgotten`);
      assert.equal(launchShape(f, 'cx4', cx4Switch[fixtures.indexOf(f)]!)[0]![5], 'no', `${f.side.label}: never two agents`);
    }

    // a native switch whose server is killed while it stops an agent that ignores SIGHUP: the request reads
    // execution_unknown, the fence evidence stays, and the owner's recovery releases the fence
    await ask('switch cx5 to travel', 'cx5', {action: 'switch_account', account: 'travel'});
    await claim('switch cx5 to travel');
    const cx5Before = fixtures.map(f => launches(f, 'cx5').length);
    const cx5Created = await incarnations('cx5'), cx5Pids = pidsOf('cx5');
    // one side after the other, so that each server is back as soon as possible within its host's stop: while the
    // host still stops the agent the release is not confirmed (503, the evidence kept); once the stop is over it is
    const released: Normal[] = [];
    let refusalsSeen = 0;
    for (const f of fixtures) {
      const id = idOf('switch cx5 to travel')(f);
      const releaseFence = (): Buffer => http('POST', actions(id, 'recover-fence'), f.side.token, 'bearer', '{"action":"release_fence"}');
      const switching = f.side.send(http('POST', actions(id, 'decision'), f.side.token, 'cookie-origin',
        JSON.stringify({approve: true, claim_nonce: claims.get('switch cx5 to travel')![fixtures.indexOf(f)]}))).catch(() => null);
      await waitFor(`${f.side.label}: the stop of cx5's agent begun`, 60000, () => stopBegun(f, 'cx5'));
      await f.side.killServer();
      await switching;
      assert.ok(fs.existsSync(fencePath(f, id)), `${f.side.label}: the switch of cx5 fenced before its stop`);
      await restart(f);
      // what the host had done before the request and after its answer: the agent ignores SIGHUP, so while it lives
      // the host is still in its stop's grace; a new incarnation means the stop is over
      const overBefore = (await f.side.listed()).get('cx5') !== cx5Created.get(f);
      let last = mask(f, await f.side.send(releaseFence()));
      const stoppingAfter = alive(cx5Pids.get(f)!);
      if (stoppingAfter)
        assert.deepEqual([last.status, last.body], [503, 'Fence release could not be confirmed; inspect before another action'],
          `${f.side.label}: the release refused while the host still stops the agent`);
      if (overBefore) assert.equal(last.status, 200, `${f.side.label}: the release confirmed once the stop is over`);
      if (last.status === 503) {
        refusalsSeen += 1;
        assert.ok(fs.existsSync(fencePath(f, id)), `${f.side.label}: the evidence kept on a 503`);
        await waitFor(`${f.side.label}: the fence released`, 40000, async () => {
          if (alive(cx5Pids.get(f)!)) return false;
          last = mask(f, await f.side.send(releaseFence()));
          return last.status !== 503;
        });
      }
      released.push(last);
    }
    // the refusal is only observable while a server restarts within the host's grace (3 s): on a slow machine both
    // sides may come back after it, and only the release is then checked
    if (refusalsSeen === 0) console.log('# the 503 of a release during the stop not observed: both servers restarted after the host\'s grace');
    compared += 1;
    statuses.push(['recover, the killed switch', released[0]!.status]);
    try { assert.deepEqual(released[1], released[0]); } catch {
      failures.push(`recover, the killed switch:\n  mesh-web ${JSON.stringify(released[0])}\n  front  ${JSON.stringify(released[1])}`);
    }
    await stopFinished('cx5', cx5Created, cx5Pids);
    await both('the killed switch, read again', 'GET', f => `${REQUEST}?id=${idOf('switch cx5 to travel')(f)}`, 'cx5');
    await decide('the killed switch, decided again', 'switch cx5 to travel', {approve: true});
    await recover('recover, the killed switch again', idOf('switch cx5 to travel'));
    for (const f of fixtures) {
      assert.ok(!fs.existsSync(fencePath(f, idOf('switch cx5 to travel')(f))), `${f.side.label}: the fence evidence removed`);
      assert.equal(launches(f, 'cx5').length, cx5Before[fixtures.indexOf(f)], `${f.side.label}: cx5 not started again`);
      assert.ok(agentsOf(f.sids.get('cx5')!).length <= 1, `${f.side.label}: at most one agent on cx5's conversation`);
    }

    // Codex can expose its resume arguments during startup, then exit without opening the rollout.
    await Promise.all(fixtures.map(async f => {
      const inventory = JSON.parse((await f.side.send(http('GET', '/api/sessions', f.side.token, 'cookie-origin'))).body).mesh;
      const entry = inventory.find((session: {id: string}) => session.id === 'cx4');
      const selection = {id: 'cx4', created: entry.created, conversation: entry.agent.session_id, pid: entry.agent.pid};
      const before = launches(f, 'cx4').length;
      fs.writeFileSync(`${f.log}.cx4.fail-resume`, '');
      const result = await f.side.send(http('POST', operatorRestart, f.side.token, 'cookie-origin', JSON.stringify(selection)));
      assert.equal(result.status, 200);
      assert.equal(JSON.parse(result.body).state, 'failed');
      assert.match(JSON.parse(result.body).result.error, /recover the conversation from History/);
      assert.equal(launches(f, 'cx4').length, before + 1, 'no automatic duplicate launch');
      assert.ok(fs.existsSync(path.join(f.side.where.home, '.agent-accounts/travel/.codex/sessions/2026/11/20', `rollout-2026-11-20T10-00-00-${selection.conversation}.jsonl`)));
      fs.unlinkSync(`${f.log}.cx4.fail-resume`);
      const empty = JSON.parse((await f.side.send(http('GET', '/api/sessions', f.side.token, 'cookie-origin'))).body).mesh
        .find((session: {id: string}) => session.id === 'cx4');
      assert.equal(empty.agent, null);
      const closed = await hostRequest(f.side.socket, {op: 'kill_if', name: 'cx4', created: empty.created}) as {ok: boolean};
      assert.equal(closed.ok, true);
      await waitFor('the empty terminal closes', 20000, async () => !(await f.side.listed()).has('cx4'));
      const recovered = await f.side.send(http('POST', '/api/history/resume', f.side.token, 'cookie-origin', JSON.stringify({
        agent: 'codex', id: selection.conversation, account: 'travel',
      })));
      assert.equal(recovered.status, 200, recovered.body);
      const id = JSON.parse(recovered.body).id;
      await waitFor('the exact conversation recovered through History', 20000, async () => {
        const inventory = JSON.parse((await f.side.send(http('GET', '/api/sessions', f.side.token, 'cookie-origin'))).body).mesh;
        return inventory.some((session: {id: string; agent?: {session_id: string; foreground: boolean}}) =>
          session.id === id && session.agent?.session_id === selection.conversation && session.agent.foreground);
      });
    }));

    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(f.side.label, f.side.output());
      assert.doesNotMatch(f.side.output(), /handler failed|Traceback/, `${f.side.label}: a handler failed`);
    }
    const expected: Record<string, number> = {
      'decision auth none': 401, 'recover auth none': 401, 'decision auth cx1': 401, 'recover auth cx1': 401,
      'decision auth shell1': 401, 'recover auth shell1': 401, 'decision auth cookie': 404,
      'recover auth cookie': 404, 'decision auth cookie-origin': 404, 'recover auth cookie-origin': 404,
      'decision auth bearer': 404, 'recover auth bearer': 404, 'decision body empty': 400,
      'decision body not json': 400, 'decision body array': 400, 'decision body no claim': 400,
      'decision body approve not a bool': 400, 'decision body claim not a string': 400,
      'decision body revision not a string': 400, 'decision body extra field': 400,
      'decision body unknown request': 404, 'ask restart cx1': 202, 'claim restart cx1': 200,
      'decide restart cx1': 200, 'decide restart cx1 again': 200, 'ask restart cx1 with a model': 202,
      'claim restart cx1 with a model': 200, 'decide restart cx1 with a model': 200, 'ask settings cx1': 202,
      'claim settings cx1': 200, 'decide settings cx1': 200, 'ask restart cx1, denied': 202,
      'claim restart cx1, denied': 200, 'decide restart cx1, denied': 200, 'approve after a denial': 409,
      'ask restart cl1': 202, 'claim restart cl1': 200, 'decide restart cl1': 200, 'ask create codex': 202,
      'claim create codex': 200, 'decide create, no revision': 400, 'decide create, stale revision': 409,
      'decide create': 200, 'ask restart cx3': 202, 'claim restart cx3': 200,
      'decide restart cx3': 200, 'ask switch cx1 to work': 202, 'recover body empty': 400,
      'recover body other action': 400, 'recover body extra field': 400, 'recover, unknown request': 404,
      'recover, not a switch': 404, 'recover, an orphan without evidence': 404, 'recover, no evidence': 404,
      'recover, unreadable evidence': 404, "recover, another session's evidence": 409,
      'recover, terminal not found': 409, 'recover, a checkpoint': 409, 'abandon, a checkpoint': 409,
      'ask restart cx2': 202, 'claim restart cx2': 200, 'the killed restart, read again': 404,
      'the killed restart, decided again': 200,
      'claim switch cx1 to work': 200, 'decide switch cx1 to work': 200, 'ask switch cx4 to travel': 202,
      'ask switch cx6 to work': 202, 'claim switch cx6 to work': 200,
      'the killed legacy switch, read again': 404,
      'the killed legacy switch, decided again': 200, 'ask switch cx4 to work, a marker left': 202,
      'claim switch cx4 to work, a marker left': 200, 'decide switch cx4 to work, a marker left': 200,
      'ask switch cx4 to trap': 202, 'claim switch cx4 to trap': 200, 'decide switch cx4 to trap': 200,
      'claim switch cx4 to travel': 200, 'decide switch cx4 to travel': 200, 'ask switch cx5 to travel': 202,
      'claim switch cx5 to travel': 200, 'the killed switch, read again': 404,
      'the killed switch, decided again': 200, 'recover, the killed switch': 200,
      'recover, the killed switch again': 404,
    };
    if (process.env.REQ_STATUSES) console.log(JSON.stringify(Object.fromEntries(statuses)));
    assert.deepEqual(failures, [], `${failures.length} of ${compared} answers differ:\n${failures.join('\n')}`);
    assert.deepEqual(Object.fromEntries(statuses), expected, 'the statuses');
    assert.deepEqual(Object.fromEntries(states), {
      'decide restart cx1': 'completed', 'decide restart cx1 again': 'completed', 'decide restart cx1 with a model': 'completed',
      'decide settings cx1': 'completed', 'decide restart cx1, denied': 'rejected', 'decide restart cl1': 'failed',
      'decide create': 'completed', 'decide restart cx3': 'completed',
      'the killed restart, decided again': 'execution_unknown',
      'decide switch cx1 to work': 'completed', 'the killed legacy switch, decided again': 'execution_unknown',
      'decide switch cx4 to work, a marker left': 'failed', 'decide switch cx4 to trap': 'failed',
      'decide switch cx4 to travel': 'completed',
      'the killed switch, decided again': 'execution_unknown',
    }, 'the requests\' states');

  } finally {
    for (const f of fixtures) {
      if (process.env.REQ_DEBUG) console.log(`--- ${f.side.label} output\n${f.side.output()}`);
      await f.side.stopServer();
      await f.side.stopHost();
      spawnSync('pkill', ['-KILL', '-f', path.join(f.bin, 'real', 'codex')]);
      fs.rmSync(f.bin, {recursive: true, force: true});
      removeScratch(f.side.where.scratch);
    }
  }
});
