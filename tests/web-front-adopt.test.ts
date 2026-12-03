// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/adopt answered by the front's adopt owner (ocaml/web/lifecycle/adopt_owner.ml) against server.py.
// Each side has its own home, configuration directory and real native PTY host, with fake agent programs in
// ~/.local/bin. The agents to adopt run in terminals outside the mesh (`script`, a pty of their own): each side gets
// its own, started the same way in the same folders, and its requests name its own terminal. Both listings see every
// terminal of the machine, so only the pids the test started are ever sent. Both sides get the same requests in the
// same order; every answer must be equal but for the headers each server writes itself and the side's own pids and
// folders; the statuses and the outcomes are pinned. A refusal leaves the agent running; an adoption stops it and
// resumes its conversation in a mesh session whose agent received sessiontoken.issue(name, nonce) of its incarnation.
// The idle watcher of each side resumes a pending terminal once its agent reports idle, and the listing shows the
// move. Needs MESH_PTYHOST_CMD (the native PTY host).
import assert from 'node:assert/strict';
import {execFileSync, spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {installFakeClaude, MANAGED} from './claude-wake-lib.ts';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {exchange, parseResponse, sleep} from './web-front-lib.ts';
import {HISTORY, HOST, http, normalise, Side, type Normal} from './web-front-sides-lib.ts';

const PYTHON = process.env.MESH_PYTHON || 'python3';
const SID_A = '11111111-2222-4333-8444-555555555555';   // adopted by hand
const SID_F = '22222222-3333-4444-8555-666666666666';   // its folder removed
const SID_O = '33333333-4444-4555-8666-777777777777';   // outside the workspace roots
const SID_T = '44444444-5555-4666-8777-888888888888';   // ignores SIGTERM
const SID_I = '55555555-6666-4777-8888-999999999999';   // reports idle: the watcher adopts it
const SID_C = '66666666-7777-4888-8999-aaaaaaaaaaaa';   // a Copilot outside the mesh (no hook reports it)
const NO_PID = 4_194_305;                                // above Linux's largest pid_max

/** A fake agent: answers --version, else records its words and environment and waits, its process named as the
 * agent (argv[0]) so that the listing recognises it. */
function fakeAgent(bin: string, name: string, version: string, waits = 'sleep 600; :'): void {
  fs.writeFileSync(path.join(bin, name), `#!/bin/bash
case "$1" in --version) echo '${version}'; exit 0;; esac
printf '%s\\n' "$0" "$@" > "$HOME/agent-argv-$MESH_SESSION"
env > "$HOME/agent-env-$MESH_SESSION"
exec -a "$0" bash -c '${waits}' "$0" "$@"
`, {mode: 0o755});
}

function pythonSigned(confDir: string, token: string): unknown {
  return JSON.parse(execFileSync(PYTHON, ['-I', '-c', `
import json, pathlib, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
import sessiontoken
sessiontoken.configure(pathlib.Path(sys.argv[1], "token").read_text().strip())
print(json.dumps(sessiontoken.signed(sys.argv[2])))
`, confDir, token], {encoding: 'utf8'}));
}

const tokenHttp = (target: string, token: string): Buffer =>
  Buffer.from(`GET ${target} HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: MeshSession ${token}\r\nConnection: close\r\n\r\n`, 'latin1');

function pythonToken(confDir: string, name: string, nonce: string): string {
  return execFileSync(PYTHON, ['-I', '-c', `
import pathlib, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
import sessiontoken
sessiontoken.configure(pathlib.Path(sys.argv[1], "token").read_text().strip())
print(sessiontoken.issue(sys.argv[2], sys.argv[3]))
`, confDir, name, nonce], {encoding: 'utf8'}).trim();
}

const alive = (pid: number): boolean => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch { return false; }
};

/** A terminal outside the mesh: `script` gives the command a pty of its own; its session leader is the row's pid. */
class Outside {
  readonly child: ChildProcess;
  leader = 0;
  constructor(command: string, cwd: string, home: string) {
    this.child = spawn('script', ['-qfec', command, '/dev/null'], {cwd, stdio: 'ignore', detached: true,
      env: {PATH: process.env.PATH, HOME: home, SHELL: '/bin/bash', LANG: 'C'}});
  }
  async started(): Promise<number> {
    await waitFor('a terminal outside the mesh started', 10000, async () => {
      for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) === this.child.pid) this.leader = Number(pid);
        } catch { /* gone */ }
      }
      return this.leader !== 0;
    });
    return this.leader;
  }
  kill(): void { try { process.kill(-this.child.pid!, 'SIGKILL'); } catch { /* gone */ } }
}

/** Record the adopted Codex argv and hold the original conversation's rollout open for discovery. */
function installAdoptableCodex(bin: string): void {
  const real = path.join(bin, 'real');
  fs.mkdirSync(real);
  const runner = path.join(real, 'codex');
  // The Linux discovery requires the process name as well as argv[0] to be codex.
  fs.symlinkSync('/bin/bash', runner);
  const script = path.join(bin, 'adoptable-codex.sh');
  fs.writeFileSync(script, [
    'if [ "$1" = --version ]; then echo "codex-cli 0.135.0"; exit 0; fi',
    'day="$HOME/.codex/sessions/2026/11/20"',
    'mkdir -p "$day"',
    'rollout="$day/rollout-2026-11-20T10-00-00-$2.jsonl"',
    'printf \'{"type":"session_meta","payload":{"id":"%s","cwd":"%s"}}\\n\' "$2" "$PWD" >> "$rollout"',
    'exec 3<"$rollout"',
    'if [ -n "$MESH_SESSION" ]; then',
    '  printf \'%s\\0\' "$@" > adopted-argv.tmp',
    '  mv adopted-argv.tmp adopted-argv',
    'fi',
    'while :; do sleep 0.2; done',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/bash\nexec -a codex '${runner}' '${script}' "$@"\n`, {mode: 0o755});
}

test('the front adopts terminals outside the mesh as server.py does (POST /api/adopt), on real PTY hosts', {timeout: 900_000}, async () => {
  assert.ok(fs.existsSync(HISTORY), `mesh-history is required: ${HISTORY}`);
  const python = new Side('python', await scratchHome('front-adopt-py-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const front = new Side('front', await scratchHome('front-adopt-oc-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const sides = [python, front];
  const terminals: Outside[] = [];
  /** each side's terminals, by role */
  const pids = new Map<Side, Record<string, number>>(sides.map(side => [side, {}]));
  let compared = 0;
  const outcomes: [string, number, unknown][] = [];
  const failures: string[] = [];
  const placeholders = (side: Side, text: string): string => {
    let out = text.replaceAll(side.where.confDir, '<CONF>').replaceAll(side.where.home, '<HOME>')
      .replaceAll(side.where.scratch, '<SCRATCH>');
    for (const [role, pid] of Object.entries(pids.get(side)!)) out = out.replaceAll(String(pid), `<${role}>`);
    return out;
  };
  /** The same request to each side in turn, built for that side; their answers must be equal. */
  const both = async (name: string, make: (side: Side) => Buffer | Promise<Buffer>): Promise<Normal[]> => {
    const answers: Normal[] = [];
    for (const side of sides) {
      const answer = await side.send(await make(side));
      const body = placeholders(side, answer.body);
      const headers = body === answer.body ? answer.headers : answer.headers.filter(([header]) => header !== 'content-length');
      answers.push({...answer, headers, body});
    }
    compared += 1;
    let body: unknown = answers[0]!.body;
    try { body = JSON.parse(answers[0]!.body); } catch { /* text */ }
    outcomes.push([name, answers[0]!.status, body]);
    try { assert.deepEqual(answers[1], answers[0]); } catch {
      failures.push(`${name}:\n  python ${JSON.stringify(answers[0])}\n  front  ${JSON.stringify(answers[1])}`);
    }
    return answers;
  };
  const adopt = (name: string, body: string | Buffer | ((side: Side) => string)) =>
    both(name, side => http('POST', '/api/adopt', side.token, typeof body === 'function' ? body(side) : body));
  const of = (role: string) => (side: Side) => pids.get(side)![role]!;
  const adoptOf = (name: string, role: string, mode: unknown) =>
    adopt(name, side => JSON.stringify({pid: of(role)(side), mode}));
  type Row = {pid: number; pending?: boolean; cwd?: string; agent?: {pid?: number; type?: string; session_id?: string} | null};
  const sessionsOf = async (side: Side): Promise<{external: Row[]; moved: Record<string, string>}> =>
    JSON.parse((await side.send(http('GET', '/api/sessions', side.token))).body) as {external: Row[]; moved: Record<string, string>};
  const rowOf = async (side: Side, role: string): Promise<Row | undefined> =>
    (await sessionsOf(side)).external.find(row => row.pid === of(role)(side));
  const pending = (side: Side): Record<string, unknown> => {
    try { return JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'pending.json'), 'utf8')) as Record<string, unknown>; }
    catch { return {}; }
  };
  try {
    for (const side of sides) {
      const bin = path.join(side.where.home, '.local', 'bin');
      fs.mkdirSync(bin, {recursive: true});
      fs.writeFileSync(path.join(side.where.home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n', {mode: 0o600});
      fakeAgent(bin, 'claude', '2.1.100 (Claude Code)');
      fakeAgent(bin, 'pi', '0.70.0');
      fakeAgent(bin, 'copilot', 'GitHub Copilot CLI 1.0.0');
      // an agent that ignores SIGTERM: the adoption waits for its end, then gives up
      const stuckBin = path.join(side.where.scratch, 'stuck-bin');
      fs.mkdirSync(stuckBin);
      fakeAgent(stuckBin, 'claude', '2.1.100 (Claude Code)', 'trap "" TERM; while :; do sleep 1; done');
      for (const folder of ['proj', 'gone', 'stuck', 'idle']) fs.mkdirSync(path.join(side.where.home, 'work', folder), {recursive: true});
      fs.mkdirSync(path.join(side.where.scratch, 'outside'));
      fs.mkdirSync(path.join(side.where.scratch, 'outsider'));
      const settings = path.join(side.where.scratch, 'launch-settings.json');
      fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [side.where.home], enabled_agents: ['claude', 'codex']}));
      side.where.env.MESH_LAUNCH_SETTINGS = settings;
      const platform = path.join(side.where.scratch, 'mesh-platform');
      fs.writeFileSync(platform, `#!/bin/sh
case "$2" in
list) echo '{"accounts": []}';;
*) echo '{"error": "unsupported"}'; exit 2;;
esac
`, {mode: 0o755});
      side.where.env.MESH_MESH_PLATFORM_CMD = platform;
      fs.mkdirSync(side.where.confDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(path.join(side.where.confDir, 'accounts.json'), '{}', {mode: 0o600});
      // a request saved by an earlier run for a terminal that is gone: loaded at start, dropped by the first round
      fs.writeFileSync(path.join(side.where.confDir, 'pending.json'), JSON.stringify({[NO_PID]: {since: 1, agent_pid: NO_PID}}), {mode: 0o600});
      await side.startHost();
    }
    await python.startServer();
    fs.writeFileSync(path.join(front.where.confDir, 'token'), python.token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    await front.startServer();
    front.token = python.token;

    // refusals of the body, the method and the credential: no terminal is looked at
    await adopt('empty body', '');
    await adopt('not json', '{"pid":');
    await adopt('array', '[]');
    await adopt('pid missing', '{"mode":"resume"}');
    await adopt('pid true', '{"pid":true,"mode":"resume"}');
    await adopt('pid 1.0', '{"pid":1.0,"mode":"resume"}');
    await adopt('pid a string', '{"pid":"1","mode":"resume"}');
    await adopt('bad utf-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));
    await adopt('over 1 MiB', JSON.stringify({pid: 1, pad: 'x'.repeat(1 << 20)}));
    await adopt('unknown pid', JSON.stringify({pid: NO_PID, mode: 'resume'}));
    await adopt('unknown pid, unknown mode', JSON.stringify({pid: NO_PID, mode: 'x'}));
    await adopt('unknown pid, cancel', JSON.stringify({pid: NO_PID, mode: 'cancel'}));
    await both('GET', side => http('GET', '/api/adopt', side.token));
    await both('no credential', () => Buffer.from(`POST /api/adopt HTTP/1.1\r\nHost: ${HOST}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
    await both('a wrong token', () => http('POST', '/api/adopt', 'x'.repeat(43), '{}'));

    // each side's terminals: an agent with its conversation reported (A), one without (N), a plain shell (S), an agent
    // whose folder goes away (F), one outside the workspace roots (O), one that ignores SIGTERM (T)
    for (const side of sides) {
      const home = side.where.home, claude = path.join(home, '.local', 'bin', 'claude');
      const outsider = path.join(side.where.scratch, 'outsider');
      const start = async (role: string, command: string, cwd: string, sid?: string) => {
        const terminal = new Outside(command, cwd, outsider);
        terminals.push(terminal);
        const pid = await terminal.started();
        pids.get(side)![role] = pid;
        if (sid) {
          fs.mkdirSync(path.join(home, '.claude', 'sessions'), {recursive: true});
          fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({pid, sessionId: sid}));
        }
      };
      await start('A', `${claude} --resume ${SID_A}`, path.join(home, 'work', 'proj'), SID_A);
      await start('N', claude, path.join(home, 'work', 'proj'));
      await start('S', 'sleep 600; :', path.join(home, 'work', 'proj'));
      await start('F', `${claude} --resume ${SID_F}`, path.join(home, 'work', 'gone'), SID_F);
      await start('O', `${claude} --resume ${SID_O}`, path.join(side.where.scratch, 'outside'), SID_O);
      await start('P', path.join(home, '.local', 'bin', 'pi'), path.join(home, 'work', 'proj'));
      await start('C', `${path.join(home, '.local', 'bin', 'copilot')} --resume=${SID_C}`, path.join(home, 'work', 'proj'));
      await start('T', `${path.join(side.where.scratch, 'stuck-bin', 'claude')} --resume ${SID_T}`, path.join(home, 'work', 'stuck'), SID_T);
    }
    for (const side of sides)
      await waitFor(`${side.label}: the terminals listed`, 30000, async () => {
        const external = (await sessionsOf(side)).external;
        const row = (role: string) => external.find(r => r.pid === of(role)(side));
        return row('A')?.agent?.session_id === SID_A && row('N')?.agent?.type === 'claude' && row('S') !== undefined
          && row('F')?.agent?.session_id === SID_F && row('O')?.agent?.session_id === SID_O && row('T')?.agent?.session_id === SID_T
          && row('P')?.agent?.type === 'pi' && row('C')?.agent?.type === 'copilot';
      });
    for (const side of sides) fs.rmdirSync(path.join(side.where.home, 'work', 'gone'));
    if (process.env.ADOPT_DEBUG) for (const side of sides) console.log(side.label, JSON.stringify(await sessionsOf(side), null, 1));

    // the request saved before the start is dropped by the watcher's first round: its terminal is gone
    for (const side of sides)
      await waitFor(`${side.label}: the saved request dropped`, 20000, async () => JSON.stringify(pending(side)) === '{}');

    // the modes
    await adoptOf('mode missing', 'A', undefined);
    await adoptOf('mode unknown', 'A', 'later');
    await adoptOf('mode not a string', 'A', ['resume']);
    await adoptOf('when-idle, a shell', 'S', 'when-idle');
    await adoptOf('resume, a shell', 'S', 'resume');
    await adoptOf('resume, no conversation id', 'N', 'resume');
    await adoptOf('resume, folder gone', 'F', 'resume');
    await adoptOf('resume, outside the roots', 'O', 'resume');
    await adoptOf('when-idle, Pi', 'P', 'when-idle');
    await adoptOf('when-idle, Copilot', 'C', 'when-idle');
    await adoptOf('resume, Copilot', 'C', 'resume');
    await adoptOf('when-idle', 'A', 'when-idle');
    for (const side of sides) {
      assert.deepEqual(Object.keys(pending(side)), [String(of('A')(side))], `${side.label}: pending.json`);
      await waitFor(`${side.label}: A shown pending`, 15000, async () => (await rowOf(side, 'A'))?.pending === true);
    }
    await adoptOf('when-idle, again', 'A', 'when-idle');
    await adoptOf('cancel', 'A', 'cancel');
    await adoptOf('cancel, not pending', 'A', 'cancel');
    for (const side of sides) {
      assert.deepEqual(pending(side), {}, `${side.label}: pending.json after the cancel`);
      await waitFor(`${side.label}: A not pending`, 15000, async () => (await rowOf(side, 'A'))?.pending === false);
    }
    for (const side of sides) for (const role of ['A', 'N', 'S', 'F', 'O', 'P', 'C', 'T'])
      assert.ok(alive(of(role)(side)), `${side.label}: ${role} still runs after the refusals`);

    // the PTY host is down: refused before the agent is stopped
    for (const side of sides) await side.stopHost();
    await adoptOf('resume, PTY host down', 'A', 'resume');
    for (const side of sides) await side.startHost();
    for (const side of sides) assert.ok(alive(of('A')(side)), `${side.label}: A still runs with no PTY host`);

    // an agent that does not stop: a second adoption while the first waits is refused, the first gives up after 10 s
    const stuck = await Promise.all(sides.map(async side => {
      // the first answer comes after the 10 s wait for the agent's end
      const send = async () => normalise(parseResponse((await exchange(side.where.port,
        http('POST', '/api/adopt', side.token, JSON.stringify({pid: of('T')(side), mode: 'resume'})), {quiet: 30000})).data, false));
      const first = send();
      await sleep(2500);
      const second = await send();
      return [await first, second].map(answer => [answer.status, placeholders(side, answer.body)]);
    }));
    assert.deepEqual(stuck[1], stuck[0], 'the stuck agent: python then front');
    assert.deepEqual(stuck[0], [[409, 'The process did not stop; nothing was restarted'],
      [409, 'A restart is already in progress for this agent']]);
    for (const side of sides) assert.ok(alive(of('T')(side)), `${side.label}: T ignored SIGTERM`);

    // adopted by hand, its pending request forgotten
    await adoptOf('when-idle before the resume', 'A', 'when-idle');
    await adoptOf('resume', 'A', 'resume');
    for (const side of sides) {
      assert.deepEqual(pending(side), {}, `${side.label}: pending.json after the resume`);
      await waitFor(`${side.label}: A stopped`, 10000, async () => !alive(of('A')(side)));
    }
    await adoptOf('resume, gone', 'A', 'resume');
    // another agent outside the mesh on the conversation proj-claude now runs
    for (const side of sides) {
      const home = side.where.home;
      const terminal = new Outside(`${path.join(home, '.local', 'bin', 'claude')} --resume ${SID_A}`, path.join(home, 'work', 'proj'),
        path.join(side.where.scratch, 'outsider'));
      terminals.push(terminal);
      const pid = await terminal.started();
      pids.get(side)!.D = pid;
      fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({pid, sessionId: SID_A}));
    }
    for (const side of sides)
      await waitFor(`${side.label}: D listed`, 30000, async () => (await rowOf(side, 'D'))?.agent?.session_id === SID_A);
    await adoptOf('resume, its conversation running in the mesh', 'D', 'resume');

    // the idle watcher: an agent that reports idle is adopted after two idle polls
    for (const side of sides) {
      const home = side.where.home;
      const terminal = new Outside(`${path.join(home, '.local', 'bin', 'claude')} --resume ${SID_I}`, path.join(home, 'work', 'idle'),
        path.join(side.where.scratch, 'outsider'));
      terminals.push(terminal);
      const pid = await terminal.started();
      pids.get(side)!.I = pid;
      fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({pid, sessionId: SID_I, status: 'idle'}));
    }
    for (const side of sides)
      await waitFor(`${side.label}: I listed`, 30000, async () => (await rowOf(side, 'I'))?.agent?.session_id === SID_I);
    await adoptOf('when-idle, idle', 'I', 'when-idle');
    for (const side of sides)
      await waitFor(`${side.label}: I moved by the watcher`, 40000, async () =>
        (await sessionsOf(side)).moved[`t${of('I')(side)}`] === 'idle-claude');
    for (const side of sides) {
      assert.ok(!alive(of('I')(side)), `${side.label}: I stopped`);
      assert.deepEqual(pending(side), {}, `${side.label}: pending.json after the watcher`);
    }

    if (process.env.ADOPT_DEBUG) console.log(JSON.stringify(outcomes, null, 1), failures.join('\n'), front.output());
    // the statuses and the outcomes themselves: the same failure on both sides must not pass
    const statuses: Record<string, number> = {
      'over 1 MiB': 413, 'GET': 405, 'no credential': 401, 'a wrong token': 401,
      'unknown pid': 404, 'unknown pid, unknown mode': 404, 'unknown pid, cancel': 404,
      'resume, folder gone': 409, 'resume, outside the roots': 403, 'resume, PTY host down': 503,
      'when-idle': 200, 'when-idle, again': 200, 'cancel': 200, 'cancel, not pending': 200,
      'when-idle before the resume': 200, 'resume': 200, 'resume, gone': 404, 'when-idle, idle': 200,
      'resume, Copilot': 409, 'resume, its conversation running in the mesh': 200,
    };
    assert.deepEqual(outcomes.map(([name, status]) => [name, status]), outcomes.map(([name]) => [name, statuses[name] ?? 400]), 'the statuses');
    const result = (name: string) => outcomes.find(([n]) => n === name)![2];
    assert.equal(result('pid missing'), 'Integer pid expected');
    assert.equal(result('pid true'), 'Integer pid expected');
    assert.equal(result('unknown pid'), 'Session not found');
    assert.equal(result('mode unknown'), 'Unknown mode');
    assert.equal(result('when-idle, a shell'), 'No recognized agent in this session');
    assert.equal(result('resume, a shell'), 'No recognized agent in this session');
    assert.equal(result('resume, no conversation id'), 'Session ID not found');
    assert.match(String(result('resume, folder gone')), /^Folder not found \(<HOME>\/work\/gone.*\): the agent was not stopped$/);
    assert.deepEqual(result('when-idle'), {pending: true});
    assert.deepEqual(result('cancel'), {pending: false});
    assert.deepEqual(result('cancel, not pending'), {pending: false});
    assert.deepEqual(result('resume'), {id: 'proj-claude'});
    assert.equal(result('when-idle, Pi'), 'Pi does not report a reliable idle state; manual restart only');
    assert.equal(result('when-idle, Copilot'), 'This agent does not report a reliable idle state; manual restart only');
    assert.match(String(result('resume, Copilot')), /^The conversation of a Copilot running outside the mesh cannot be known/);
    // server.py does not refuse it: the conversation then runs in two mesh sessions
    assert.deepEqual(result('resume, its conversation running in the mesh'), {id: 'proj-claude-2'});
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);

    // the adopted conversations run in the mesh, their agents with sessiontoken.issue(name, nonce) of the incarnation
    for (const side of sides) for (const [name, sid] of [['proj-claude', SID_A], ['idle-claude', SID_I]] as const) {
      const listed = (await hostRequest(side.socket, {op: 'list'}) as {name: string; meta: Record<string, unknown>}[]).find(item => item.name === name);
      assert.ok(listed, `${side.label}: ${name} runs in the mesh`);
      const dump = path.join(side.where.home, `agent-env-${name}`);
      await waitFor(`${side.label}: the adopted agent's environment`, 15000, async () => fs.existsSync(dump) && fs.statSync(dump).size > 0);
      const env = new Map(fs.readFileSync(dump, 'utf8').split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      assert.equal(env.get('MESH_SESSION'), name);
      const token = env.get('MESH_SESSION_TOKEN')!;
      assert.equal(token, pythonToken(side.where.confDir, name, String(listed.meta.nonce)), `${side.label}: the token of ${name}`);
      const argv = fs.readFileSync(path.join(side.where.home, `agent-argv-${name}`), 'utf8').split('\n');
      assert.deepEqual(argv.slice(argv.indexOf('--resume'), argv.indexOf('--resume') + 2), ['--resume', sid], `${side.label}: ${argv.join(' ')}`);
      assert.deepEqual(pythonSigned(side.where.confDir, token), [name, String(listed.meta.nonce)], `${side.label}: sessiontoken.signed accepts it`);
    }
    // the identity registry: the relaunch is new_session without a conversation, so neither server records a claim
    // (server.py's _send_launch claims only a conversation it is given); the same on both sides
    const claims = (side: Side) => (JSON.parse(fs.readFileSync(path.join(side.where.confDir, 'session-identities.json'), 'utf8')) as
      {entries: {session: {name: string}; id: string; [key: string]: unknown}[]}).entries
      .map(entry => placeholders(side, JSON.stringify([entry.session.name, entry.id, entry.state ?? null, entry.source ?? null]))).sort();
    assert.deepEqual(claims(front), claims(python), 'the identity claims');
    assert.deepEqual(claims(python), [], 'no claim recorded by an adoption');
    // a token Python issues for the front's adopted session is accepted on a session-token route, a forged one refused
    const adopted = (await hostRequest(front.socket, {op: 'list'}) as {name: string; meta: Record<string, unknown>}[]).find(item => item.name === 'proj-claude')!;
    const issued = pythonToken(front.where.confDir, 'proj-claude', String(adopted.meta.nonce));
    const accepted = await front.send(tokenHttp('/api/board/@self', issued));
    assert.equal(accepted.status, 200, `the front accepts a token Python issued: ${JSON.stringify(accepted)}`);
    const forged = issued.slice(0, -1) + (issued.endsWith('0') ? '1' : '0');
    assert.equal((await front.send(tokenHttp('/api/board/@self', forged))).status, 401, 'a forged token is refused');
    // a session's own token is not the owner's: refused on both sides alike
    const tokenOf = (side: Side) => new Map(fs.readFileSync(path.join(side.where.home, 'agent-env-proj-claude'), 'utf8').split('\n')
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])).get('MESH_SESSION_TOKEN')!;
    const [asSession] = await both('a session token', side => http('POST', '/api/adopt', tokenOf(side), JSON.stringify({pid: NO_PID, mode: 'cancel'})));
    assert.equal(asSession!.status, 401, 'a session token on an owner route');
    assert.deepEqual(failures, [], failures.join('\n'));
    for (const side of sides)
      assert.doesNotMatch(side.output(), /handler failed|native route:|Traceback/, `${side.label}: a failure was logged`);
    console.log(`adopt: ${compared} requests compared, 0 differ`);
  } finally {
    for (const terminal of terminals) terminal.kill();
    for (const side of sides) {
      await side.stopServer().catch(() => undefined);
      await side.stopHost().catch(() => undefined);
      removeScratch(side.where.scratch);
    }
  }
});

test('native adoption rebuilds the MCP bridge and gives capable Claude a wake socket', {
  timeout: 90_000, skip: MANAGED.length > 0 && 'managed Claude settings affect socket delivery',
}, async () => {
  const {bin, PATH, MESH_BIN_DIR} = installFakeClaude();
  const terminals: Outside[] = [];
  let front: Side | undefined;
  try {
    installAdoptableCodex(bin);
    const where = await scratchHome('adopt-oc-', {PATH, MESH_BIN_DIR, MESH_MESH_HISTORY_CMD: HISTORY,
      CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined});
    const side = new Side('front', where);
    front = side;
    const localBin = path.join(where.home, '.local', 'bin');
    fs.mkdirSync(localBin, {recursive: true});
    for (const agent of ['claude', 'codex']) fs.symlinkSync(path.join(bin, agent), path.join(localBin, agent));
    fs.writeFileSync(path.join(where.home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n', {mode: 0o600});
    const outsideHome = path.join(where.scratch, 'outsider');
    fs.mkdirSync(path.join(outsideHome, '.codex'), {recursive: true});
    const claudeSessions = path.join(where.home, '.claude', 'sessions');
    fs.mkdirSync(claudeSessions, {recursive: true});
    side.token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${side.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [where.home], enabled_agents: ['claude', 'codex']}));
    where.env.MESH_LAUNCH_SETTINGS = settings;
    await side.startHost();
    await side.startServer();

    const stale = '/old-install/mesh-board-mcp';
    const board = path.join(bin, 'mesh-board-mcp');
    for (const agent of ['claude', 'codex'] as const) {
      const cwd = path.join(where.home, `adopt-${agent}`);
      fs.mkdirSync(cwd);
      const sid = crypto.randomUUID();
      const oldSocket = path.join(cwd, 'outside-wake.sock');
      const oldBridge = agent === 'claude'
        ? `--mcp-config '${JSON.stringify({mcpServers: {'mesh-board': {command: stale}}})}' --messaging-socket-path '${oldSocket}'`
        : `-c 'mcp_servers.mesh-board.command=${JSON.stringify(stale)}'`;
      const resume = agent === 'claude' ? `--resume ${sid}` : `resume ${sid}`;
      const terminal = new Outside(`'${path.join(bin, agent)}' ${resume} --model x ${oldBridge}`, cwd, outsideHome);
      terminals.push(terminal);
      const pid = await terminal.started();
      if (agent === 'claude') {
        await waitFor('the external Claude binds its original socket', 5_000, () => fs.existsSync(oldSocket));
        fs.writeFileSync(path.join(claudeSessions, `${pid}.json`), JSON.stringify({pid, sessionId: sid}));
      }
      await waitFor(`${agent} is listed outside the mesh with its conversation`, 10_000, async () => {
        const listing = await side.send(http('GET', '/api/sessions', side.token));
        const {external} = JSON.parse(listing.body) as {external: {pid: number; agent?: {type: string; session_id?: string}}[]};
        const row = external.find(item => item.pid === pid);
        return row?.agent?.type === agent && row.agent.session_id === sid;
      });
      const response = await side.send(http('POST', '/api/adopt', side.token, JSON.stringify({pid, mode: 'resume'})));
      assert.equal(response.status, 200, response.body);
      const {id} = JSON.parse(response.body) as {id: string};
      assert.ok(id);
      const argvFile = path.join(cwd, agent === 'claude' ? 'argv.json' : 'adopted-argv');
      const tokenFile = path.join(cwd, 'token');
      await waitFor(`${agent} writes the adopted launch`, 10_000, () => fs.existsSync(argvFile)
        && (agent === 'codex' || (fs.existsSync(tokenFile) && fs.statSync(tokenFile).size > 0)));
      const content = fs.readFileSync(argvFile, 'utf8');
      const words = agent === 'claude' ? JSON.parse(content) as string[] : content.split('\0').slice(0, -1);
      const resumeFlag = agent === 'claude' ? '--resume' : 'resume';
      assert.ok(words.includes(resumeFlag));
      assert.equal(words[words.indexOf(resumeFlag) + 1], sid);
      const model = words.findIndex(word => word === '--model' || word === '-m');
      assert.ok(model >= 0, 'adoption keeps the requested model');
      assert.equal(words[model + 1], 'x');
      assert.ok(words.every(word => !word.includes(stale)), 'adoption removes the stale bridge');

      if (agent === 'codex') {
        const commands = words.filter(word => word.startsWith('mcp_servers.mesh-board.command='));
        assert.deepEqual(commands, [`mcp_servers.mesh-board.command=${JSON.stringify(board)}`]);
        assert.ok(words.some(word => word.startsWith('mcp_servers.mesh-board.env_vars=') && word.includes('MESH_SESSION_TOKEN')));
        assert.ok(!words.includes('--messaging-socket-path'));
        continue;
      }

      const servers = words.flatMap((word, i) => word === '--mcp-config'
        ? [JSON.parse(words[i + 1]!) as {mcpServers: {'mesh-board'?: {command: string}}}]
        : []).flatMap(config => config.mcpServers['mesh-board'] ?? []);
      assert.deepEqual(servers.map(server => server.command), [board]);
      const sessions = await hostRequest(side.socket, {op: 'list'}) as {name: string; meta: {nonce?: string}}[];
      const nonce = sessions.find(item => item.name === id)?.meta.nonce;
      assert.match(nonce ?? '', /^[0-9a-f]{32}$/);
      const hash = crypto.createHash('sha256').update('session-mesh/claude-wake\0' + nonce).digest('hex').slice(0, 20);
      const socket = path.join(path.dirname(side.socket), 'claude-wake', `${hash}.sock`);
      const flag = '--messaging-socket-path';
      assert.equal(words.filter(word => word === flag || word.startsWith(`${flag}=`)).length, 1);
      assert.equal(words[words.indexOf(flag) + 1], socket);
      await waitFor('the adopted Claude binds its wake socket', 5_000, () => fs.existsSync(socket));
      assert.ok(fs.lstatSync(socket).isSocket());
      await new Promise<void>((resolve, reject) => {
        const client = net.createConnection(socket, () => client.end('fixture wake\n', resolve));
        client.once('error', reject);
      });
      const received = path.join(cwd, 'socket.log');
      await waitFor('the adopted Claude receives the line on its wake socket', 5_000,
        () => fs.existsSync(received) && fs.readFileSync(received, 'utf8') === 'fixture wake\n');
    }
  } finally {
    for (const terminal of terminals) terminal.kill();
    if (front) {
      await front.stopServer().catch(() => undefined);
      await front.stopHost().catch(() => undefined);
      removeScratch(front.where.scratch);
    }
    removeScratch(bin);
  }
});
