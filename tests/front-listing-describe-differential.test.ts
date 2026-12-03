// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// discover.describe, as the front's listing computes it (ocaml/mesh_sessions/discover, through the probe
// MESH_DISCOVER_DESCRIBE_PROBE), against discover.py itself, for every agent kind: Claude (with and without its
// metadata and transcript), Codex (a rollout held open, `codex resume <id>`, the lone Codex of a folder), Pi,
// OpenCode (both store layouts, a lone OpenCode and one started with -s), Gemini, Antigravity, Copilot, Vibe, a
// shell and a process that does not exist. The processes are real ones this test starts, each a session leader
// in its own folder; the agents' files are in one fixture home both read. Each pid's description is compared
// byte for byte (json.dumps), with no field masked: the times are file times and process start times both read
// from the same files, and every "busy" window is pinned by a modification time in the future. The rollout
// header cache each side writes (codex-rollout-meta.json) is compared too: its layout, and the rows of the fixture.
import assert from 'node:assert/strict';
import {spawn, spawnSync, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nativeProbe, REPO} from './native-probe.ts';

const PROBE = nativeProbe('MESH_DISCOVER_DESCRIBE_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';
const RUNS = 3;

const PY_PROBE = `
import json, sys
sys.path.insert(0, sys.argv[1])
import discover
procs = discover.snapshot()
with discover.listing_scope():
    for pid in sys.argv[2:]:
        try:
            print(json.dumps(discover.describe(procs, int(pid))))
        except Exception:
            print("raised")
`;

const FUTURE = Math.floor(Date.now() / 1000) + 3600;   // a "busy" agent: written after it started, within 20 s of now
const ids = {
  claude: '11111111-2222-4333-8444-555555555555',
  claudeLost: '22222222-2222-4333-8444-555555555555',
  claudeLong: '99999999-2222-4333-8444-555555555555',
  codexOpen: '33333333-2222-4333-8444-555555555555',
  codexNamed: '44444444-2222-4333-8444-555555555555',
  codexLone: '55555555-2222-4333-8444-555555555555',
  pi: '66666666-2222-4333-8444-555555555555',
  copilot: '77777777-2222-4333-8444-555555555555',
  vibe: '88888888-2222-4333-8444-555555555555',
  opencode: 'ses_lonefixture01',
  opencodeNamed: 'ses_namedfixture1',
  agy: 'agyconversation01',
};

const lines = (rows: unknown[]): string => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

function write(file: string, text: string, mtime?: number): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
  if (mtime !== undefined) fs.utimesSync(file, mtime, mtime);
}

function seedClaude(home: string, pid: number, lostPid: number, cwd: string): void {
  write(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({
    pid, sessionId: ids.claude, cwd, name: 'fixture', status: 'waiting', waitingFor: 'permission', statusUpdatedAt: 1_700_000_100_123}));
  write(path.join(home, '.claude', 'projects', '-fixture', `${ids.claude}.jsonl`), lines([
    {type: 'summary', summary: 'A fixture conversation'},
    {type: 'user', cwd, message: {role: 'user', content: [{type: 'text', text: 'list   the\nfiles'}]}},
    {type: 'assistant', cwd, message: {id: 'm1', role: 'assistant', content: [{type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion',
      input: {questions: [{question: 'Which one?', options: [{label: 'First'}, {label: 'Second'}]}]}}]}},
  ]), 1_700_000_200.25);
  // a conversation id whose transcript is not there, a time in floating milliseconds, a status that is not waiting
  write(path.join(home, '.claude', 'sessions', `${lostPid}.json`), JSON.stringify({
    sessionId: ids.claudeLost, status: 'busy', waitingFor: 'ignored', statusUpdatedAt: 1_700_000_100_123.5, name: null}));
}

// a transcript past the 1.5 MB window (its title is before it), with a CR alone, a raw U+2028 inside a string
// (str.splitlines cuts the line there) and a line without its final newline
function seedLongClaude(home: string, pid: number, cwd: string): void {
  write(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({sessionId: ids.claudeLong, status: 'idle'}));
  const filler = JSON.stringify({type: 'user', cwd, message: {role: 'user', content: 'x'.repeat(1000)}});
  write(path.join(home, '.claude', 'projects', '-long', `${ids.claudeLong}.jsonl`),
    JSON.stringify({type: 'summary', summary: 'Lost title'}) + '\n' + (filler + '\n').repeat(1600) +
    JSON.stringify({type: 'user', cwd, message: {role: 'user', content: 'kept'}}) + '\r' +
    JSON.stringify({type: 'user', cwd, message: {role: 'user', content: 'cut\u2028here'}}).replace('\\u2028', '\u2028') + '\n' +
    JSON.stringify({type: 'assistant', message: {role: 'assistant', content: 'no newline'}}), 1_700_000_500);
}

function rollout(id: string, cwd: string, reply: string): string {
  return lines([
    {type: 'session_meta', payload: {id, cwd, source: 'cli'}},
    {type: 'turn_context', payload: {cwd}},
    {type: 'response_item', payload: {type: 'message', role: 'user', content: [{type: 'input_text', text: 'what changed?'}]}},
    {type: 'event_msg', payload: {type: 'agent_message', message: reply}},
  ]);
}

function seedCodex(home: string, dirs: {open: string; named: string; lone: string}): string {
  const day = new Date();
  const folder = path.join(home, '.codex', 'sessions', String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  const open = path.join(folder, `rollout-open-${ids.codexOpen}.jsonl`);
  write(open, rollout(ids.codexOpen, dirs.open, 'held open'), FUTURE);
  write(path.join(folder, `rollout-named-${ids.codexNamed}.jsonl`), rollout(ids.codexNamed, dirs.named, 'named'), 1_700_000_300);
  write(path.join(folder, `rollout-lone-${ids.codexLone}.jsonl`), rollout(ids.codexLone, dirs.lone, 'alone'), FUTURE + 10);
  // a sub-agent's rollout in the lone folder: never taken
  write(path.join(folder, 'rollout-sub.jsonl'), lines([{type: 'session_meta', payload: {id: 'sub', cwd: dirs.lone, source: {subagent: 'x'}}}]), FUTURE + 20);
  return open;
}

function seedPi(home: string, cwd: string): void {
  write(path.join(home, '.pi', 'agent', 'sessions', 'p', 'one.jsonl'), lines([
    {type: 'session', version: 3, cwd, id: ids.pi},
    {message: {role: 'user', content: [{type: 'text', text: 'pi prompt'}]}},
    {message: {role: 'assistant', content: [{type: 'text', text: 'pi answer'}]}},
  ]) + '['.repeat(100_000) + '\n', FUTURE);
  // another folder's transcript: not this Pi's
  write(path.join(home, '.pi', 'agent', 'sessions', 'p', 'two.jsonl'), lines([{type: 'session', version: 3, cwd: '/elsewhere', id: ids.codexLone}]), FUTURE);
}

function seedOpencode(dataHome: string, lone: string, named: string): void {
  const file = path.join(dataHome, 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file);
  const ms = FUTURE * 1000;
  // OpenCode 2: session_v2 and session_message
  db.exec(`CREATE TABLE session_v2 (id TEXT, directory TEXT, parent_id TEXT, time_archived INTEGER, time_updated INTEGER,
    time_busy INTEGER, time_idle INTEGER);
    CREATE TABLE session_message (session_id TEXT, type TEXT, seq INTEGER, data TEXT);`);
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, NULL, NULL, ?, ?, ?)').run(ids.opencode, lone, ms, ms, ms - 5);
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(ids.opencode, 'user', 1, JSON.stringify({text: 'oc prompt'}));
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(ids.opencode, 'assistant', 2,
    JSON.stringify({content: [{type: 'text', text: 'oc first'}, {type: 'text', text: 'oc last'}]}));
  // OpenCode 1: session, message, part
  db.exec(`CREATE TABLE session (id TEXT, directory TEXT, parent_id TEXT, time_archived INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  db.prepare('INSERT INTO session VALUES (?, ?, NULL, NULL, ?)').run(ids.opencodeNamed, named, 1_700_000_400_500);
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', ids.opencodeNamed, ms, JSON.stringify({role: 'user'}));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('p1', 'm1', ids.opencodeNamed, ms, JSON.stringify({type: 'text', text: 'v1 prompt'}));
  db.close();
}

function seedVibe(vibeHome: string, cwd: string): void {
  write(path.join(vibeHome, 'logs', 'session', 'unified', 'a', 'meta.json'),
    JSON.stringify({session_id: ids.vibe, environment: {working_directory: cwd}}), FUTURE);
  write(path.join(vibeHome, 'logs', 'session', 'unified', 'b', 'meta.json'),
    JSON.stringify({session_id: ids.codexLone, parent_session_id: 'x', environment: {working_directory: cwd}}), FUTURE);
}

function leader(command: string, args: string[], cwd: string, children: ChildProcess[]): number {
  const child = spawn(command, args, {cwd, detached: true, stdio: 'ignore', env: {PATH: '/usr/bin:/bin'}});
  children.push(child);
  return child.pid!;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): string {
  const result = spawnSync(command, args, {env, cwd, encoding: 'utf8', timeout: 60_000});
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return result.stdout;
}

test('discover.describe of every agent kind is the same in the front as in discover.py', {timeout: 300_000}, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'describe-diff-'));
  const children: ChildProcess[] = [];
  try {
    const home = path.join(work, 'home');
    const dataHome = path.join(work, 'data');
    const vibeHome = path.join(work, 'vibe');
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin, {recursive: true});
    const dir = (name: string): string => { const d = path.join(work, 'cwd', name); fs.mkdirSync(d, {recursive: true}); return d; };
    const dirs = Object.fromEntries(['claude', 'claude2', 'claude3', 'codexOpen', 'codexNamed', 'codexLone', 'pi', 'opencode',
      'opencodeNamed', 'gemini', 'agy', 'copilot', 'vibe', 'shell'].map(n => [n, dir(n)])) as Record<string, string>;
    const script = (name: string, body: string): string => {
      const file = path.join(bin, name);
      fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, {mode: 0o755});
      return file;
    };
    for (const agent of ['claude', 'pi', 'opencode', 'gemini', 'agy', 'copilot', 'vibe']) script(agent, 'exec 9>/dev/null; sleep 1000');
    const codexOpenFile = seedCodex(home, {open: dirs.codexOpen!, named: dirs.codexNamed!, lone: dirs.codexLone!});
    script('codex', 'exec 3<"$1"; sleep 1000');
    // `codex resume <id>`: argv[0] is codex (node's own name is then its thread's, the agent is found by argv)
    const named = path.join(work, 'named');
    fs.mkdirSync(named);
    fs.symlinkSync(process.execPath, path.join(named, 'codex'));
    fs.writeFileSync(path.join(dirs.codexNamed!, 'resume'), 'setTimeout(() => undefined, 1e7);\n');

    const pids: Record<string, number> = {};
    pids.claude = leader(path.join(bin, 'claude'), [], dirs.claude!, children);
    pids.claude2 = leader(path.join(bin, 'claude'), [], dirs.claude2!, children);
    pids.claude3 = leader(path.join(bin, 'claude'), ['--resume', 'x'], dirs.claude3!, children);
    pids.codexOpen = leader(path.join(bin, 'codex'), [codexOpenFile], dirs.codexOpen!, children);
    pids.codexNamed = leader(path.join(named, 'codex'), ['resume', ids.codexNamed], dirs.codexNamed!, children);
    pids.codexLone = leader(path.join(bin, 'codex'), ['/dev/null'], dirs.codexLone!, children);
    pids.pi = leader(path.join(bin, 'pi'), [], dirs.pi!, children);
    pids.opencode = leader(path.join(bin, 'opencode'), [], dirs.opencode!, children);
    pids.opencodeNamed = leader(path.join(bin, 'opencode'), ['-s', ids.opencodeNamed], dirs.opencodeNamed!, children);
    pids.gemini = leader(path.join(bin, 'gemini'), [], dirs.gemini!, children);
    pids.agy = leader(path.join(bin, 'agy'), ['--conversation', ids.agy], dirs.agy!, children);
    pids.copilot = leader(path.join(bin, 'copilot'), [`--resume=${ids.copilot}`], dirs.copilot!, children);
    pids.vibe = leader(path.join(bin, 'vibe'), [], dirs.vibe!, children);
    pids.shell = leader('sleep', ['1000'], dirs.shell!, children);
    pids.gone = 0x3fff_fff0;
    await new Promise(resolve => setTimeout(resolve, 500));   // the scripts have exec'd, the rollout is open

    seedClaude(home, pids.claude, pids.claude2, dirs.claude!);
    seedLongClaude(home, pids.claude3, dirs.claude3!);
    seedPi(home, dirs.pi!);
    seedOpencode(dataHome, dirs.opencode!, dirs.opencodeNamed!);
    seedVibe(vibeHome, dirs.vibe!);

    const names = Object.keys(pids);
    const argv = names.map(n => String(pids[n]));
    const probeDir = path.join(work, 'probe');
    fs.mkdirSync(probeDir);
    fs.writeFileSync(path.join(probeDir, 'describe.py'), PY_PROBE);
    const env = (cache: string): NodeJS.ProcessEnv => ({PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8',
      XDG_DATA_HOME: dataHome, VIBE_HOME: vibeHome, MESH_CACHE_DIR: path.join(work, cache),
      MESH_CONF_DIR: path.join(work, `conf-${cache}`)});

    let compared = 0;
    const failures: string[] = [];
    for (let runIndex = 0; runIndex < RUNS; runIndex += 1) {
      for (const cache of ['cache-python', 'cache-front']) fs.rmSync(path.join(work, cache), {recursive: true, force: true});
      const python = run(PYTHON, ['-I', path.join(probeDir, 'describe.py'), REPO, ...argv], env('cache-python'), probeDir).trimEnd().split('\n');
      const front = run(PROBE, argv, env('cache-front'), probeDir).trimEnd().split('\n');
      assert.equal(front.length, names.length);
      assert.equal(python.length, names.length);
      names.forEach((name, i) => {
        compared += 1;
        if (python[i] !== front[i]) failures.push(`${name}:\n  python ${python[i]}\n  front  ${front[i]}`);
      });
      // the rows of the fixture's rollouts: the Codex processes of the machine add rows of their own, whose files
      // may grow between the two runs
      const meta = (cache: string): string => {
        const text = fs.readFileSync(path.join(work, cache, 'codex-rollout-meta.json'), 'utf8');
        assert.match(text, /^\{"v": 1, "files": \{/);
        const files = (JSON.parse(text) as {files: Record<string, unknown>}).files;
        return JSON.stringify(Object.entries(files).filter(([file]) => file.startsWith(home + path.sep)));
      };
      compared += 1;
      if (meta('cache-python') !== meta('cache-front')) failures.push(`codex-rollout-meta.json:\n  python ${meta('cache-python')}\n  front  ${meta('cache-front')}`);
      if (runIndex === 0) {
        // what the scenario covers: each kind found, with its conversation where discover can name one
        const rows = Object.fromEntries(names.map((n, i) => [n, JSON.parse(front[i]!) as {agent: Record<string, unknown> | null}]));
        const source = (n: string): unknown => rows[n]!.agent?.identity_source;
        assert.equal(rows.claude!.agent!.ask_id, 'toolu_1');
        assert.equal(rows.claude2!.agent!.session_id, ids.claudeLost);
        assert.equal(rows.claude3!.agent!.title, null);
        assert.equal(rows.claude3!.agent!.said, 'no newline');
        assert.equal(source('codexOpen'), 'open_rollout');
        assert.equal(source('codexNamed'), 'argv_resume');
        assert.equal(source('codexLone'), 'cwd_unique');
        assert.equal(source('pi'), 'unique_pi_transcript');
        assert.equal(rows.pi!.agent!.said, 'pi answer');
        assert.equal(source('opencode'), 'unique_opencode_session');
        assert.equal(rows.opencode!.agent!.said, 'oc last');
        assert.equal(source('opencodeNamed'), 'argv_session');
        assert.equal(rows.opencodeNamed!.agent!.last, 'v1 prompt');
        assert.equal(rows.gemini!.agent!.type, 'gemini');
        assert.equal(source('agy'), 'argv_conversation');
        assert.equal(source('copilot'), 'argv_session');
        assert.equal(source('vibe'), 'unique_vibe_session');
        assert.equal(rows.shell!.agent, null);
      }
    }
    assert.deepEqual(failures, [], `${failures.length} of ${compared} differ:\n${failures.join('\n')}`);
    console.log(`describe differential: ${compared} compared, 0 differ`);
  } finally {
    for (const child of children) {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }
    fs.rmSync(work, {recursive: true, force: true});
  }
});
