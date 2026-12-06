// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The idle watcher of ocaml/idle_watch against server.py's (looks_idle, idle_watcher, _watch_one,
// load_pending, save_pending): server.py is imported in a confined process (temporary HOME and
// configuration directory, a free port that nothing listens on), its listing and restart replaced by
// the scenario's, and its real idle_watcher run for the scenario's turns; the OCaml probe
// (ocaml/idle_watch/test/idle_watch_probe.ml, in tests/native-probes.txt) runs the owner and its loop on
// the same turns. The pending requests, the moves, the restarts asked and pending.json must be equal,
// byte for byte for the file, and each side reads the file the other wrote. server.py's answers are recorded in
// tests/fixtures/golden/idle-watch.json (tests/helpers/golden.ts): without server.py, the probe is checked
// against them.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import {Golden} from './helpers/golden.ts';
import {nativeProbe, REPO} from './native-probe.ts';

const PROBE = nativeProbe('MESH_IDLE_WATCH_PROBE');
const GOLDEN = new Golden('idle-watch');
const PYTHON = process.env.MESH_PYTHON || 'python3';

let base: string;
beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-watch-')); });
afterEach(() => fs.rmSync(base, {recursive: true, force: true}));

const PRELUDE = `
import sys, json, asyncio, types
sys.path.insert(0, ${JSON.stringify(REPO)})
import server
from aiohttp import web
`;

function python(code: string, input: unknown): any {
  const home = path.join(base, 'home');
  fs.mkdirSync(home, {recursive: true});
  const out = execFileSync(PYTHON, ['-I', '-c', PRELUDE + code], {
    cwd: base, input: JSON.stringify(input), encoding: 'utf8', timeout: 60000,
    env: {PATH: process.env.PATH, HOME: home, MESH_CONF_DIR: path.join(base, 'conf'), MESH_CACHE_DIR: path.join(base, 'cache'),
      MESH_PORT: '1', LANG: 'C.UTF-8'},
  });
  return JSON.parse(out.trim().split('\n').pop()!);
}

function probe(args: string[], input: unknown = null): any {
  const out = execFileSync(PROBE, args, {input: JSON.stringify(input), encoding: 'utf8', timeout: 60000});
  return JSON.parse(out.trim().split('\n').pop()!);
}

const SCENARIO = `
steps = json.loads(sys.stdin.read())
pending_file = server.PENDING_FILE
state = {"i": -1, "now": 0.0}
resumes = []
class Stop(BaseException): pass
async def fake_sleep(_seconds):
    state["i"] += 1
    if state["i"] >= len(steps):
        raise Stop()
    state["now"] = float(steps[state["i"]]["now"])
async def fake_sessions(**_kw):
    step = steps[state["i"]]
    if "error" in step:
        raise RuntimeError(step["error"])
    return {"external": step.get("rows", [])}
async def fake_resume(target):
    resumes.append(target["pid"])
    r = steps[state["i"]]["resume"]
    if "ok" in r:
        return r["ok"]
    if "crash" in r:
        raise RuntimeError(r["crash"])
    if r["status"] == 503:
        raise web.HTTPServiceUnavailable(text=r["text"])
    raise web.HTTPConflict(text=r["text"])
server.asyncio = types.SimpleNamespace(**{k: getattr(asyncio, k) for k in dir(asyncio) if not k.startswith("__")})
server.asyncio.sleep = fake_sleep
server.time = types.SimpleNamespace(time=lambda: state["now"])
server.sessions = fake_sessions
server.resume_target = fake_resume
server.load_pending()
try:
    asyncio.run(server.idle_watcher(None))
except Stop:
    pass
print(json.dumps({"pending": list(server.PENDING), "done": [[k, v] for k, v in server.DONE.items()], "resumes": resumes,
                  "file": pending_file.read_text() if pending_file.exists() else None}))
`;

const claude = (pid: number, apid: number, status: string | null): unknown =>
  ({pid, agent: {pid: apid, type: 'claude', status, updated: null}});
const codex = (pid: number, apid: number, updated: number | null): unknown =>
  ({pid, agent: {pid: apid, type: 'codex', status: null, updated}});

/** Each turn of the scenarios: the time, the listing's external rows (or its failure), the restart's answer. */
const SCENARIOS: Record<string, {file: string | null; steps: unknown[]}> = {
  'two idle polls, a busy one between, a restart that works': {
    file: '{"11": {"since": 1.0, "agent_pid": 110}, "12": {"since": 2.5, "agent_pid": 120}}',
    steps: [
      {now: 1000, rows: [claude(11, 110, 'idle'), codex(12, 120, 800)], resume: {ok: 'mesh-a'}},
      {now: 1005, rows: [claude(11, 110, 'busy'), codex(12, 120, 800)], resume: {ok: 'mesh-b'}},
      {now: 1010, rows: [claude(11, 110, 'waiting'), codex(12, 120, 800)], resume: {ok: 'mesh-c'}},
      {now: 1015, rows: [claude(11, 110, 'idle')], resume: {ok: 'mesh-d'}},
    ],
  },
  'transient, lasting and crashing restarts': {
    file: '{"1": {"agent_pid": 10}, "2": {"agent_pid": 20}, "3": {"agent_pid": 30}}',
    steps: [
      {now: 1000, rows: [claude(1, 10, 'idle'), claude(2, 20, 'idle'), claude(3, 30, 'idle')], resume: {status: 503, text: 'host down'}},
      {now: 1005, rows: [claude(1, 10, 'idle'), claude(2, 20, 'idle'), claude(3, 30, 'idle')], resume: {status: 503, text: 'host down'}},
      {now: 1010, rows: [claude(1, 10, 'idle'), claude(2, 20, 'idle')], resume: {status: 409, text: 'A restart is already in progress for this agent'}},
      {now: 1015, rows: [claude(1, 10, 'idle'), claude(2, 20, 'idle')], resume: {status: 409, text: 'Folder not found'}},
      {now: 1020, rows: [claude(1, 10, 'idle'), claude(2, 20, 'idle')], resume: {status: 409, text: 'x'}},
      {now: 1025, rows: [claude(1, 10, 'idle'), claude(2, 20, 'idle')], resume: {crash: 'boom'}},
      {now: 1030, rows: [claude(1, 10, 'idle'), claude(2, 20, 'idle')], resume: {crash: 'boom'}},
    ],
  },
  'agents that change, go, are not observable, or stored values that cannot be read': {
    file: '{"1": {"agent_pid": 10}, "2": {"agent_pid": 20.0}, "3": {"agent_pid": 30}, "4": {"x": 1}, "5": [1], "6": null, ' +
      '"7": {"agent_pid": "70"}, " +8": {"agent_pid": 80}, "9": {"agent_pid": 90}, "10": {"agent_pid": true}}',
    steps: [
      {now: 1000, error: 'host down', resume: {ok: 'n'}},
      {now: 1005, rows: [claude(1, 11, 'idle'), claude(2, 20, 'idle'), {pid: 3, agent: {pid: 30, type: 'pi', status: 'idle'}},
        claude(4, 40, 'idle'), claude(5, 50, 'idle'), claude(7, 70, 'idle'), claude(8, 80, 'idle'), {pid: 9, agent: null},
        claude(10, 1, 'idle'), claude(6, 60, 'idle')], resume: {ok: 'moved-2'}},
      {now: 1010, rows: [claude(2, 20, 'idle'), claude(8, 80, 'idle'), claude(10, 1, 'idle')], resume: {ok: 'moved'}},
    ],
  },
  'nothing pending: the listing is not read': {file: '{}', steps: [{now: 1, error: 'never read', resume: {ok: 'x'}}]},
  'an unreadable file is ignored': {file: '{"1": {"agent_pid": 1}, "x": {}}', steps: [{now: 1, rows: [], resume: {ok: 'x'}}]},
  'no file': {file: null, steps: [{now: 1, rows: [], resume: {ok: 'x'}}]},
};

describe('idle watcher: OCaml against server.py (or its recorded answers)', () => {
  test('looks_idle agrees on a table of agents and times', () => {
    const agents: unknown[] = [];
    for (const type of ['claude', 'codex', 'opencode', 'pi', 'copilot', 'gemini', 'agy', 'vibe', 'other'])
      for (const status of [null, 'idle', 'waiting', 'shell', 'busy'])
        for (const updated of [null, 0, 1, 909, 910, 909.5, 2000])
          for (const now of [1000, 1000.25])
            agents.push([now, {pid: 1, type, status, updated}]);
    const py = GOLDEN.value('looks_idle', () => python('cases = json.loads(sys.stdin.read())\nout = []\nfor now, a in cases:\n    server.time = types.SimpleNamespace(time=lambda: now)\n    out.append(server.looks_idle(a))\nprint(json.dumps(out))', agents));
    const ml = probe(['looks'], agents);
    assert.equal(py.length, agents.length);
    assert.ok(py.some((x: boolean) => x) && py.some((x: boolean) => !x));
    assert.deepEqual(ml, py);
  });

  for (const [name, {file, steps}] of Object.entries(SCENARIOS)) {
    test(`idle_watcher: ${name}`, () => {
      const pending = path.join(base, 'conf', 'pending.json');
      const seed = (): void => {
        fs.rmSync(path.join(base, 'conf'), {recursive: true, force: true});
        fs.mkdirSync(path.join(base, 'conf'), {recursive: true});
        if (file !== null) fs.writeFileSync(pending, file);
      };
      seed();
      const py = GOLDEN.value(`idle_watcher: ${name}`, () => python(SCENARIO, steps));
      seed();
      const ml = probe(['scenario', pending], steps);
      assert.deepEqual(ml, py);
    });
  }

  test('each reads the pending.json the other wrote', () => {
    const pending = path.join(base, 'conf', 'pending.json');
    const values = '{"1": {"since": 1700000000.123456, "agent_pid": 2}, " 3": {"since": 1e+16, "agent_pid": 4, "\\u00e9": "\\u2603 \\ud83d\\ude00"}, ' +
      '"5": [1, 2.5, null, true, "x"], "01": {"since": 5}}';
    fs.mkdirSync(path.dirname(pending), {recursive: true});
    fs.writeFileSync(pending, values);
    // json.dumps of PENDING after load_pending, on each side, byte for byte
    const dumpPy = 'server.load_pending()\nprint(json.dumps(json.dumps({str(k): v for k, v in server.PENDING.items()})))';
    const dumpMl = (): string => execFileSync(PROBE, ['load', pending], {encoding: 'utf8'}).trimEnd();
    assert.equal(dumpMl(), GOLDEN.value('load_pending of the values', () => python(dumpPy, null)));
    // Python writes the file (save_pending), OCaml reads it
    const written = GOLDEN.value('save_pending of the values', () => {
      python('server.load_pending()\nserver.save_pending()\nprint(1)', null);
      assert.equal(fs.statSync(pending).mode & 0o777, 0o600);
      return fs.readFileSync(pending, 'utf8');
    });
    fs.writeFileSync(pending, written);
    assert.equal(dumpMl(), written);
    // OCaml's text (dump_pending, what its save_pending writes), Python reads it
    fs.writeFileSync(pending, dumpMl());
    assert.equal(GOLDEN.value('load_pending of the OCaml text', () => python(dumpPy, null)), written);
  });
});
