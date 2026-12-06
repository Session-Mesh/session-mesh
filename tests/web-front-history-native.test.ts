// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The History routes on the front's own owners (ocaml/web/lifecycle/history_owner.ml, bound by the production
// composition that front_all_web.exe runs) against server.py, each with its own home and real native PTY host, fake
// agent programs in ~/.local/bin and the same conversations on disk. Every answer must be equal but for the headers
// each server writes itself and the per-side values (home, uuid, nonce, token, port); the statuses are pinned.
//
// Checked: the refusals of POST /api/history/resume before and at the launch (credentials, origin, agent, id,
// account, an unindexed conversation, a folder outside the workspace roots); a real launch of Claude and Codex through
// the launch owner (the session's name, the words the agent receives, what the PTY host records); a second click
// during the grace period and after it (HIST_RESUMING, then the recently started set); a conversation that only a
// hook reported (its session is live: DELETE answers 409 and a resume answers that session, nothing started); a
// configuration write honoured by the next resume (workspace roots narrowed, an agent disabled, an option stored then
// removed); and the set of recently started conversations shared by POST /api/restore and the History resume, both
// ways, after the PTY host was killed and started again.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, scratchHome, setFixturePath} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, HOST, http, Side, type Normal} from './web-front-sides-lib.ts';
import {sleep} from './web-front-lib.ts';

const SID_A = '0a1b2c3d-1111-2222-3333-44445555a001';   // resumed, then clicked again
const SID_OUT = '0a1b2c3d-1111-2222-3333-44445555a002';   // its folder is outside the workspace roots
const GEM_HOOK = 'c0ffee00-1111-4222-8333-44445555a003';   // a Gemini hook reports it for a running session
const GEM_RESTORED = 'c0ffee00-1111-4222-8333-44445555a009';   // reported by a hook, then restored
const SID_DEL = '0a1b2c3d-1111-2222-3333-44445555a004';   // deleted
const SID_ROOTS = '0a1b2c3d-1111-2222-3333-44445555a005';   // resumed after the roots are narrowed
const SID_OFF = '0a1b2c3d-1111-2222-3333-44445555a006';   // resumed after Claude is disabled
const SID_OPT = '0a1b2c3d-1111-2222-3333-44445555a007';   // resumed with a stored option
const SID_NOOPT = '0a1b2c3d-1111-2222-3333-44445555a008';   // resumed after the option is removed
const CODEX_A = '019a0000-aaaa-bbbb-cccc-00000000a001';
const GRACE = 2;   // MESH_HISTORY_RESUME_GRACE, seconds
const OLD = new Date(Date.now() - 3600_000);   // older than the 2 min that keep a transcript from a delete

/** A fake agent: answers --version, else records its words and environment and waits (its shell stays its parent). */
function fakeAgent(bin: string, name: string, version: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh
case "$1" in --version) echo '${version}'; exit 0;; esac
printf '%s\\n' "$0" "$@" > "$HOME/agent-argv-$MESH_SESSION"
env > "$HOME/agent-env-$MESH_SESSION"
sleep 600
`, {mode: 0o755});
}

function put(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
  fs.utimesSync(file, OLD, OLD);
}

const claudeTranscript = (home: string, sid: string, cwd: string): void =>
  put(path.join(home, '.claude', 'projects', '-p', `${sid}.jsonl`), [
    {type: 'user', timestamp: '2026-10-01T10:00:00Z', cwd, message: {content: `prompt of ${sid}`}},
    {type: 'assistant', timestamp: '2026-10-01T10:00:05Z', message: {id: 'm1', model: 'claude-x', content: 'an answer'}},
  ]);

/** The side's own values replaced by placeholders, in every string of a JSON value. */
function placeholders(side: Side, value: unknown): unknown {
  const text = JSON.stringify(value)
    .replaceAll(side.where.confDir, '<CONF>').replaceAll(side.where.home, '<HOME>').replaceAll(side.where.scratch, '<SCRATCH>')
    .replace(/ms1\.[A-Za-z0-9_-]+\.[0-9a-f]{32}\.[0-9a-f]{64}/g, '<TOKEN>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, '<UUID>')
    .replace(/[0-9a-f]{32}/g, '<NONCE>')
    .replace(/mesh_elev=[A-Za-z0-9_-]{43}/g, 'mesh_elev=<ELEV>')
    .replaceAll(`MESH_PORT=${side.where.port}`, 'MESH_PORT=<PORT>').replaceAll(`"${side.where.port}"`, '"<PORT>"');
  return JSON.parse(text);
}

const cookieOf = (side: Side): string => crypto.createHmac('sha256', side.token).update('session-mesh').digest('hex');

/** A request with the owner's browser cookie (and the elevation, when the side has one). */
function browser(side: Side, method: string, target: string, body: string, origin = `http://${HOST}`): Buffer {
  const payload = Buffer.from(body, 'utf8');
  const cookies = [`mesh_auth=${cookieOf(side)}`, ...(elevations.has(side) ? [`mesh_elev=${elevations.get(side)}`] : [])];
  const head = `${method} ${target} HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${origin}\r\nCookie: ${cookies.join('; ')}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}
const elevations = new Map<Side, string>();

function sessionHttp(target: string, token: string, body: string): Buffer {
  const payload = Buffer.from(body, 'utf8');
  return Buffer.concat([Buffer.from(`POST ${target} HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: MeshSession ${token}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`, 'latin1'), payload]);
}

const sha = (file: string): string => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return ''; }
};

type Listed = {name: string; created: number; cwd: string; command?: string; meta: Record<string, unknown>; [key: string]: unknown};

test('the History routes on the front\'s owners answer as server.py does, on a real PTY host', {timeout: 900_000}, async () => {
  const python = new Side('python', await scratchHome('front-hist-py-'));
  const front = new Side('front', await scratchHome('front-hist-oc-'));
  const sides = [python, front];
  let compared = 0;
  const statuses: [string, number][] = [];
  const failures: string[] = [];
  const both = async (name: string, make: (side: Side) => Buffer): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) answers.push(placeholders(side, await side.send(make(side))) as Normal);
    compared += 1;
    statuses.push([name, answers[0]!.status]);
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const resume = (name: string, body: unknown) =>
    both(name, side => http('POST', '/api/history/resume', side.token, typeof body === 'string' ? body : JSON.stringify(body)));
  const listed = async (side: Side): Promise<Listed[]> => await hostRequest(side.socket, {op: 'list'}) as Listed[];
  const settingsOf = (side: Side): string => path.join(side.where.scratch, 'launch-settings.json');
  const optionsOf = (side: Side): string => path.join(side.where.confDir, 'agent-launch-options.json');
  const work = (side: Side): string => path.join(side.where.home, 'work', 'proj');
  try {
    for (const side of sides) {
      const {home, scratch, confDir} = side.where;
      const bin = path.join(home, '.local', 'bin');
      fs.mkdirSync(bin, {recursive: true});
      fakeAgent(bin, 'claude', '2.1.100 (Claude Code)');
      fakeAgent(bin, 'codex', 'codex-cli 0.140.0');
      fakeAgent(bin, 'gemini', '0.9.0');
      setFixturePath(side.where, `${bin}:${side.where.env.PATH ?? '/usr/bin:/bin'}`);
      fs.mkdirSync(path.join(home, 'work', 'proj'), {recursive: true});
      fs.mkdirSync(path.join(home, 'other'), {recursive: true});
      const outside = path.join(scratch, 'outside');
      fs.mkdirSync(outside, {recursive: true});
      for (const sid of [SID_A, SID_DEL, SID_ROOTS, SID_OFF, SID_OPT, SID_NOOPT]) claudeTranscript(home, sid, work(side));
      claudeTranscript(home, SID_OUT, outside);
      put(path.join(home, '.codex', 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-00-${CODEX_A}.jsonl`), [
        {type: 'session_meta', timestamp: '2026-10-01T10:00:00Z', payload: {id: CODEX_A, cwd: work(side), cli_version: '0.1', source: 'cli'}},
        {type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: {type: 'user_message', message: 'codex prompt'}},
      ]);
      fs.writeFileSync(settingsOf(side), JSON.stringify({v: 1, workspace_roots: [home], enabled_agents: ['claude', 'codex', 'gemini']}), {mode: 0o600});
      side.where.env.MESH_LAUNCH_SETTINGS = settingsOf(side);
      side.where.env.MESH_MESH_HISTORY_CMD = HISTORY;
      side.where.env.MESH_HISTORY_DB_DISABLE = '1';
      side.where.env.MESH_HISTORY_RESUME_GRACE = String(GRACE);
      side.where.env.TZ = 'UTC';
      fs.mkdirSync(confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(confDir, 'accounts.json'), '{}', {mode: 0o600});
      await side.startHost();
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;
    // both indexes built before the first comparison
    for (const side of sides) {
      const listing = await side.send(http('GET', '/api/history', side.token));
      assert.equal(listing.status, 200, `${side.label}: ${listing.body.slice(0, 300)}`);
    }

    // the refusals before the launch, one of each class (tests/web-front-history-resume-differential.test.ts has them all)
    await both('no credential', () => Buffer.from(`POST /api/history/resume HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    await both('a cookie from another origin', side => browser(side, 'POST', '/api/history/resume', JSON.stringify({agent: 'claude', id: SID_A}), 'https://other.example'));
    await resume('unknown agent', {agent: 'nobody', id: SID_A});
    await resume('id that is not a conversation id', {agent: 'claude', id: '../etc'});
    await resume('account that is not an alias', {agent: 'claude', id: SID_A, account: 'a b'});
    await resume('account for codex without profiles', {agent: 'codex', id: CODEX_A, account: 'work'});
    await resume('account for opencode', {agent: 'opencode', id: SID_A, account: 'work'});
    await resume('unindexed', {agent: 'claude', id: 'ffffffff-0000-0000-0000-000000000000'});
    await resume('indexed for another agent', {agent: 'codex', id: SID_A});
    await resume('folder outside the workspace roots', {agent: 'claude', id: SID_OUT});

    // a real launch, then the second click during the grace period
    await resume('claude', {agent: 'claude', id: SID_A});
    await resume('claude, clicked again at once', {agent: 'claude', id: SID_A});
    await both('codex, from the browser', side => browser(side, 'POST', '/api/history/resume', JSON.stringify({agent: 'codex', id: CODEX_A})));
    await sleep((GRACE + 1) * 1000);
    await resume('claude, clicked again after the grace period', {agent: 'claude', id: SID_A});

    // a conversation that only a hook reported: Gemini keeps no transcript Mesh follows, its hook names the
    // conversation (_apply_reported_state), which only the listing knows
    for (const [name, sid] of [['hooked', GEM_HOOK], ['restored', GEM_RESTORED]] as const) {
      await both(`a session started for the hook (${name})`, side => http('POST', '/api/new', side.token,
        JSON.stringify({cwd: work(side), preset: 'gemini', name})));
      for (const side of sides) {
        const envFile = path.join(side.where.home, `agent-env-${name}`);
        await waitFor(`${side.label}: ${name} started`, 15000, async () => fs.existsSync(envFile) && fs.statSync(envFile).size > 0);
        const token = fs.readFileSync(envFile, 'utf8').split('\n').find(line => line.startsWith('MESH_SESSION_TOKEN='))!.slice('MESH_SESSION_TOKEN='.length);
        const reported = await side.send(sessionHttp('/api/event', token,
          JSON.stringify({v: 0, type: 'working', id: 'w1', detail: {source: 'gemini', session: sid, hook: 'BeforeAgent'}})));
        assert.equal(reported.status, 200, `${side.label}: ${JSON.stringify(reported)}`);
        assert.match(reported.body, /"applied": true/, `${side.label}: the hook's report is applied: ${reported.body}`);
      }
    }
    const before = new Map(await Promise.all(sides.map(async side => [side, (await listed(side)).length] as const)));
    await both('delete, a hook reports it running', side => http('DELETE', `/api/history/gemini/${GEM_HOOK}`, side.token));
    await resume('resume, a hook reports it running', {agent: 'gemini', id: GEM_HOOK});
    for (const side of sides) assert.equal((await listed(side)).length, before.get(side), `${side.label}: nothing started for a live conversation`);
    await both('delete, not running', side => http('DELETE', `/api/history/claude/${SID_DEL}`, side.token));
    await both('delete, gone', side => http('DELETE', `/api/history/claude/${SID_DEL}`, side.token));

    // configuration writes, each honoured by the next resume
    for (const side of sides) {
      const answer = await side.send(browser(side, 'POST', '/api/config/elevate', JSON.stringify({token: side.token})));
      assert.equal(answer.status, 200, `${side.label}: elevation ${JSON.stringify(answer)}`);
      const cookie = answer.headers.find(([name, value]) => name === 'set-cookie' && value.startsWith('mesh_elev='));
      elevations.set(side, cookie![1].slice('mesh_elev='.length).split(';')[0]!);
    }
    const launch = (agents: string[], roots: (side: Side) => string[]) => (side: Side): Buffer =>
      browser(side, 'POST', '/api/config/launch', JSON.stringify({revision: sha(settingsOf(side)), enabled_agents: agents, workspace_roots: roots(side)}));
    const options = (agentOptions: Record<string, string>) => (side: Side): Buffer =>
      browser(side, 'POST', '/api/config/launch-options', JSON.stringify({revision: sha(optionsOf(side)), agent_options: agentOptions}));
    await both('roots narrowed to another folder', launch(['claude', 'codex', 'gemini'], side => [path.join(side.where.home, 'other')]));
    await resume('resume, its folder no longer in the roots', {agent: 'claude', id: SID_ROOTS});
    await both('roots back, Claude disabled', launch(['codex', 'gemini'], side => [side.where.home]));
    await resume('resume, Claude disabled', {agent: 'claude', id: SID_OFF});
    await both('Claude enabled', launch(['claude', 'codex', 'gemini'], side => [side.where.home]));
    await both('a Claude option stored', options({claude: '--model opus'}));
    await resume('resume, an option stored', {agent: 'claude', id: SID_OPT});
    await both('the Claude option removed', options({}));
    await resume('resume, the option removed', {agent: 'claude', id: SID_NOOPT});

    // what each PTY host runs, and what each agent was started with
    const recorded = async (side: Side) => (await listed(side))
      .map(({created: _c, pid: _p, activity: _a, last_input: _l, ...rest}) => placeholders(side, rest))
      .sort((a, b) => String((a as Listed).name).localeCompare(String((b as Listed).name)));
    assert.deepEqual(await recorded(front), await recorded(python), 'the sessions the PTY hosts run');
    const started = async (side: Side) => {
      const out: Record<string, unknown> = {};
      for (const session of await listed(side)) {
        const argv = path.join(side.where.home, `agent-argv-${session.name}`);
        await waitFor(`${side.label}: ${session.name} started`, 15000, async () => fs.existsSync(argv) && fs.statSync(argv).size > 0);
        out[session.name] = placeholders(side, fs.readFileSync(argv, 'utf8').split('\n'));
      }
      return out;
    };
    const startedFront = await started(front);
    assert.deepEqual(startedFront, await started(python), 'the agents\' words');
    const words = (name: string) => (startedFront[name] as string[]).join(' ');
    assert.match(words('proj-claude'), new RegExp(`--resume ${SID_A}`), 'Claude resumes its conversation');
    assert.match(words('proj-codex'), new RegExp(`resume ${CODEX_A}`), 'Codex resumes its conversation');
    const optioned = Object.keys(startedFront).find(name => words(name).includes(SID_OPT))!;
    assert.doesNotMatch(words(optioned), /--model/, 'a History resume carries no stored option, as in server.py');

    // the set of recently started conversations, shared by the restore and the History resume: the PTY host killed
    // and started again, every session is an offer
    for (const side of sides) {
      await side.stopHost();
      await side.startHost();
      const page = await side.send(http('GET', '/api/sessions', side.token));
      assert.equal(page.status, 200, `${side.label}: ${page.body.slice(0, 200)}`);
    }
    // a conversation the History resume started a moment ago is not restored
    const [restoreResumed] = await both('restore of the resumed conversation', side => http('POST', '/api/restore', side.token, JSON.stringify({names: ['proj-claude']})));
    assert.match(restoreResumed!.body, /already running/, 'the restore sees the conversation the resume started');
    // a conversation a restore started a moment ago is not resumed from the History
    const [restored] = await both('restore of a session no resume touched', side => http('POST', '/api/restore', side.token, JSON.stringify({names: ['restored']})));
    const [justRestored] = await resume('resume of the conversation just restored', {agent: 'gemini', id: GEM_RESTORED});
    assert.match(restored!.body, /"ok": true/, 'the restore started the conversation');
    assert.equal(justRestored!.body, 'This conversation was just restored: nothing was started', 'the resume sees it');

    const expected: Record<string, number> = {
      'no credential': 401, 'a cookie from another origin': 403, 'unindexed': 404, 'indexed for another agent': 404,
      'account for codex without profiles': 409, 'folder outside the workspace roots': 403,
      'claude': 200, 'claude, clicked again at once': 409, 'codex, from the browser': 200,
      'claude, clicked again after the grace period': 409, 'a session started for the hook (hooked)': 200,
      'a session started for the hook (restored)': 200,
      'delete, a hook reports it running': 409, 'resume, a hook reports it running': 200,
      'delete, not running': 200, 'delete, gone': 404,
      'roots narrowed to another folder': 200, 'resume, its folder no longer in the roots': 403,
      'roots back, Claude disabled': 200, 'resume, Claude disabled': 200, 'Claude enabled': 200,
      'a Claude option stored': 200, 'resume, an option stored': 200, 'the Claude option removed': 200,
      'resume, the option removed': 200, 'restore of the resumed conversation': 200, 'restore of a session no resume touched': 200,
      'resume of the conversation just restored': 409,
    };
    if (process.env.HISTORY_DEBUG) console.log(JSON.stringify(statuses), failures.join('\n'));
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);
    assert.deepEqual(statuses, statuses.map(([name]) => [name, expected[name] ?? 400]), 'the statuses');
    for (const side of sides)
      assert.doesNotMatch(side.output(), /handler failed|Traceback|history resume failed/, `${side.label}: a failure was logged`);
    console.log(`history: ${compared} requests compared, 0 differ`);
  } finally {
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});
