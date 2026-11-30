// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml library `mesh_discover` (ocaml/discover): the scenarios below are generated from a
// fixed seed, run through the real discover.py with `python3 -I` from a scratch directory, and compared with the
// vectors committed in ocaml/discover/test/vectors, which `dune runtest ocaml/discover` replays through the OCaml
// code. Regenerate the committed files with MESH_WRITE_VECTORS=1.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'discover', 'test', 'vectors');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';

function python(script: string, input: unknown): any {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-'));
  try {
    const output = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
SCRATCH = ${JSON.stringify(scratch)}
INPUT = json.load(sys.stdin)
${script}`], {
      cwd: scratch, input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 1 << 28,
      env: {PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, MESH_CONF_DIR: scratch},
    });
    return JSON.parse(output.trim().split('\n').at(-1)!);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(l: readonly T[]): T => l[int(l.length)];
  const chance = (p: number) => next() < p;
  return {int, pick, chance};
}
type Rng = ReturnType<typeof rng>;

function check(name: string, vector: unknown) {
  const file = path.join(DIR, name);
  if (WRITE) {
    fs.mkdirSync(DIR, {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(vector)}\n`);
    return;
  }
  assert.deepStrictEqual(JSON.parse(JSON.stringify(vector)), JSON.parse(fs.readFileSync(file, 'utf8')));
}

const hexOf = (s: string) => Buffer.from(s, 'utf8').toString('hex');

// ---------------------------------------------------------------- /proc and host rows

const PROCS_PROBE = `
import discover, sys, os, tempfile
orig = discover.read_proc_text
orig_fact = discover._fact
sys.platform = "linux"
CLOCK = {"mono": 0.0}
import time
time.monotonic = lambda: CLOCK["mono"]
def stat_case(h):
    path = os.path.join(SCRATCH, "stat")
    with open(path, "wb") as f: f.write(bytes.fromhex(h))
    discover.read_proc_text = lambda p: orig(path)
    try:
        r = discover.read_stat(1)
        return list(r) if r else None
    except (ValueError, IndexError) as e: return "error"
res = {"stats": [stat_case(h) for h in INPUT["stats"]]}
def tup(t): return list(t) if t else None
res["rows"] = [tup(discover._stat_of(r)) for r in INPUT["rows"]]
def argv(r):
    a = discover._argv_of(r)
    return None if a is None else [x.hex() for x in a]
res["argv"] = [argv(r) for r in INPUT["rows"]]
snaps = []
for reply in INPUT["replies"]:
    discover._host_processes = lambda pids=None, reply=reply: reply
    discover._facts = {}
    CLOCK["mono"] = 100.0
    s = discover._host_snapshot()
    snaps.append({"procs": sorted([pid, list(st)] for pid, st in s.items()), "rows": sorted(s.rows), "answered": s.answered,
                  "complete": s.complete, "known_complete": discover.known_complete(s)})
res["snapshots"] = snaps
res["known_complete_linux"] = discover.known_complete({})
ttys = []
for p in INPUT["ttys"]:
    discover._fact = lambda pid, key, p=p: p
    ttys.append(discover._host_tty(1))
res["ttys"] = ttys
starts = []
for v in INPUT["starts"]:
    discover._fact = lambda pid, key, v=v: v
    out = []
    for platform in ("darwin", "linux"):
        sys.platform = platform
        out.append(discover._host_start(1))
    sys.platform = "linux"
    starts.append(out)
res["starts"] = starts
# read_stat outside Linux
hs = []
for case in INPUT["host_stats"]:
    sys.platform = "darwin"
    def kill(pid, sig, how=case["kill"]):
        if how == "gone": raise ProcessLookupError()
        if how == "denied": raise PermissionError()
    os.kill = kill
    discover._host_processes = lambda pids=None, reply=case["reply"]: reply
    r = discover.read_stat(case["pid"])
    hs.append(list(r) if r else None)
    sys.platform = "linux"
res["host_stats"] = hs
# facts: a sequence of remember / fact
discover._fact = orig_fact
facts = []
for case in INPUT["facts"]:
    discover._facts = {}
    out = []
    for op in case:
        CLOCK["mono"] = op["now"]
        if op["op"] == "remember":
            discover._remember({r["pid"]: r for r in op["rows"]}, op["complete"]); out.append(None)
        else: out.append(discover._fact(op["pid"], op["key"]))
    facts.append(out)
res["facts"] = facts
print(json.dumps(res))
`;

function procsVector() {
  const r = rng(101);
  const names = ['bash', 'claude', 'a b', 'we(ird)', ')(', '', 'é', 'x'.repeat(30)];
  const statText = (): string => {
    const comm = Buffer.from(r.pick(names), 'utf8');
    const bytes = r.chance(0.1) ? Buffer.concat([comm, Buffer.from([0xff, 0xfe])]) : comm;
    const fields = ['S', '1', '2', '3', '4', '5', '6', '0'].map((f, i) => i === 0 ? f : r.chance(0.9) ? f : r.pick(['x', '-1', '+5', '1_0', '', '0x10', '1__0', '_1', '1_', ' ', '0b1', '5.0']));
    let fs_ = fields.slice(0, r.chance(0.9) ? 8 : r.int(8)).join(r.pick([' ', ' ', '  ', '\t']));
    let text = Buffer.concat([Buffer.from('123 ('), bytes, Buffer.from(`) ${fs_}`)]);
    if (r.chance(0.2)) text = Buffer.concat([text, Buffer.from('\n')]);
    if (r.chance(0.05)) text = Buffer.from(r.pick(['', '(', ')', '1 ()', '1 )(', '1 (x)', '1 (x) ', '1 (x)S', '1 (x) S 1 2 3 4 5']));
    return text.toString('hex');
  };
  const stats = Array.from({length: 400}, statText);
  const row = (): unknown => {
    const o: Record<string, unknown> = {pid: r.chance(0.95) ? r.int(100) : r.pick([null, '5', true, 1.5]), comm: r.pick(names.concat([null, 5])), state: r.pick(['S', 'R', null, 5]),
      ppid: r.pick([1, 2, 0, -1, true, '1']), pgrp: r.int(5), sid: r.int(5), tpgid: r.pick([1, 2, -1, null])};
    for (const k of Object.keys(o)) if (r.chance(0.04)) delete o[k];
    if (r.chance(0.7)) o.argv = r.pick([['claude'], ['node', '/x/pi-coding-agent/dist/cli.js'], [], ['a', 5], 'x', null, ['é', '']]);
    return r.chance(0.97) ? o : r.pick([null, 5, 'x', []]);
  };
  const rows = Array.from({length: 300}, row);
  const goodRow = (pid: number) => ({pid, comm: 'bash', state: 'S', ppid: 1, pgrp: pid, sid: pid, tpgid: pid, argv: ['bash'], cwd: '/x'});
  const replies: unknown[] = [null, {}, {processes: []}, {processes: 'x'}, {processes: [goodRow(1), goodRow(2)]}, {processes: [goodRow(1), goodRow(2)], complete: true},
    {processes: [goodRow(1), {pid: 2}], complete: true}, {processes: [goodRow(1), goodRow(1)], complete: true},
    {processes: [goodRow(3), {...goodRow(3), comm: 'other'}], complete: true}, {processes: [goodRow(1)], complete: 'yes'}];
  const ttys = ['/dev/pts/3', '/dev/ttys004', '/dev/pts/', '/dev/pts/x', '/dev/tty1', 5, null, '/dev/pts/1\n', 'x/dev/pts/1', '/dev/pts/١'];
  const starts = ['1700000000000000', '', 'x', '123456789012345678901', '12', 5, null, '００１'];
  const hostStats = [] as unknown[];
  for (const kill of ['ok', 'gone', 'denied']) for (const pid of [5, 0, -3, 2 ** 31, 2 ** 31 - 1]) {
    for (const reply of [null, {processes: [goodRow(5)]}, {processes: [goodRow(6)]}, {processes: [], errors: [{pid: 5, kind: 'not_found'}]}, {processes: [], errors: [{pid: 5, kind: 'other'}]},
      {processes: [{pid: 5}], errors: []}, {errors: 'x'}]) hostStats.push({kill, pid, reply});
  }
  const facts: unknown[] = [];
  for (let i = 0; i < 40; i++) {
    const ops = [];
    let now = 100;
    for (let j = 0; j < 12; j++) {
      now += r.pick([0, 1, 4, 5, 6, 20]);
      if (r.chance(0.4)) ops.push({op: 'remember', now, complete: r.chance(0.4), rows: [1, 2, 3].filter(() => r.chance(0.5)).map((pid) => ({...goodRow(pid), cwd: r.pick(['/a', '/b', null])}))});
      else ops.push({op: 'fact', now, pid: r.pick([1, 2, 3]), key: r.pick(['cwd', 'argv', 'missing'])});
    }
    facts.push(ops);
  }
  const input = {stats, rows, replies, ttys, starts, host_stats: hostStats, facts};
  return {input, result: python(PROCS_PROBE, input)};
}

// ---------------------------------------------------------------- classification

const AGENTS_PROBE = `
import discover
def b(h): return bytes.fromhex(h)
res = {"argv": [discover._agent_of_argv([b(x) for x in a]) for a in INPUT["argv"]]}
tables = []
for case in INPUT["tables"]:
    procs = {int(pid): tuple(st) for pid, st in case["procs"].items()}
    cmd = {int(pid): [b(x) for x in a] for pid, a in case["cmd"].items()}
    discover.cmdline = lambda pid, cmd=cmd: cmd.get(pid, [])
    out = {"sessions": {}, "fg": {}, "is_agent": {}}
    for sid in case["sids"]:
        out["sessions"][str(sid)] = discover.session_agent(procs, sid)
        out["fg"][str(sid)] = discover.foreground(procs, sid)
    for pid, st in procs.items(): out["is_agent"][str(pid)] = discover.is_agent(pid, st)
    tables.append(out)
res["tables"] = tables
res["opencode"] = [discover._argv_session([b(x) for x in a]) for a in INPUT["session_argv"]]
res["copilot"] = [discover._argv_copilot_session([b(x) for x in a]) for a in INPUT["session_argv"]]
res["vibe"] = [discover._argv_vibe_session([b(x) for x in a]) for a in INPUT["session_argv"]]
res["ids"] = [{"uuid": bool(discover.COPILOT_ID.fullmatch(s)), "opencode": bool(discover.OPENCODE_ID.fullmatch(s)), "agy": bool(discover.AGY_ID.fullmatch(s))} for s in INPUT["ids"]]
drops = []
for descs in INPUT["drops"]:
    d = json.loads(json.dumps(descs))
    discover.drop_duplicate_guessed_ids(d)
    drops.append(d)
res["drops"] = drops
print(json.dumps(res))
`;

function agentsVector() {
  const r = rng(202);
  const argv = (): string[] => {
    const word = () => r.pick(['claude', '/usr/bin/claude', 'codex', 'pi', 'node', 'nodejs', '/x/pi-coding-agent/dist/cli.js', '/y/pi-coding-agent/dist/bundle/cli.js', '/y/pi-coding-agent/dist/cli.jsx',
      '--max-old-space-size=4096', '-r', '/usr/lib/gemini', 'gemini.js', '/a/gemini/', 'gemini', 'opencode', 'vibe', 'vibe-rs', 'copilot', 'agy', 'bash', '', 'é', 'claude/', '-', '--x']);
    const n = r.int(5);
    return Array.from({length: n}, word).map(hexOf).map((h, i) => (r.chance(0.05) && i === 0 ? h + 'ff' : h));
  };
  const argvs = Array.from({length: 300}, argv);
  const tables: unknown[] = [];
  for (let t = 0; t < 120; t++) {
    const procs: Record<string, unknown> = {}, cmd: Record<string, string[]> = {};
    const n = 2 + r.int(8);
    const sids = [1, 2, 3];
    for (let i = 0; i < n; i++) {
      const pid = 1 + r.int(12);
      procs[pid] = [r.pick(['bash', 'claude', 'node', 'vibe-rs', 'codex', 'x', 'pi', 'MainThread']), 'S', r.pick([0, 1, 2, 3, 4, 5, 6, 7, 99]), r.pick([1, 2, 3, 4, 5]), r.pick([1, 2, 3]), 0, r.pick([1, 2, 3, 4, 5, 8, -1])];
      cmd[pid] = argv();
    }
    tables.push({procs, cmd, sids});
  }
  const sessionArgv: string[][] = [];
  const uuids = ['0aaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'AAAAAAAA-bbbb-cccc-dddd-eeeeeeeeeeee', 'my-feature', ''];
  const oc = ['ses_abcdefgh', 'ses_short', 'ses_' + 'a'.repeat(61), ''];
  for (let i = 0; i < 300; i++) {
    const words: string[] = [];
    for (let j = 0, m = r.int(5); j < m; j++) {
      const v = r.pick([...uuids, ...oc]);
      words.push(r.pick(['-s', '--session', '--session=' + v, '--resume', '--resume=' + v, '-r', '--session-id', '--session-id=' + v, '-r=' + v, v, 'x', '--sessions=' + v]));
    }
    sessionArgv.push(words.map(hexOf));
  }
  const ids = [...uuids, ...oc, 'abcdefgh', 'a1b2c3d4_e5', 'a'.repeat(64), 'a'.repeat(65), '_abcdefgh', 'ses_abcdefgh\n', '0aaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\n', 'é'.repeat(9)];
  const drops: unknown[] = [];
  for (let i = 0; i < 150; i++) {
    const descs = Array.from({length: 1 + r.int(5)}, () => {
      const d: Record<string, unknown> = {name: 'n'};
      if (r.chance(0.9)) d.agent = r.chance(0.95) ? {type: 'claude', session_id: r.pick(['a', 'b', 'c', null, '']), identity_source: r.pick(['cwd_unique', 'history_cwd', 'unique_x', 'argv_resume', 'pid_metadata', 'open_rollout', null, 5])} : r.pick([null, 5]);
      return d;
    });
    drops.push(descs);
  }
  const input = {argv: argvs, tables, session_argv: sessionArgv, ids, drops};
  return {input, result: python(AGENTS_PROBE, input)};
}

// ---------------------------------------------------------------- transcripts

const TRANSCRIPT_PROBE = `
import discover
res = {"lines": [discover._json_line(l) for l in INPUT["lines"]]}
def attempt(f, *a):
    try: return f(*a)
    except Exception as e: return {"python_error": type(e).__name__}   # discover.py raises on a text block that is not text
res["claude"] = [attempt(discover._claude_transcript, c["lines"], c["mtime"]) for c in INPUT["claude"]]
res["codex"] = [discover._codex_rollout(c["lines"], c["mtime"]) for c in INPUT["codex"]]
res["said"] = [discover._claude_said(c) for c in INPUT["contents"]]
res["choices"] = [discover._claude_choices(c) for c in INPUT["contents"]]
res["ask"] = [discover._claude_ask(c) if isinstance(c, list) and c else None for c in INPUT["contents"]]
res["reply"] = [discover._codex_reply(k, p) for k, p in INPUT["replies"]]
res["blocks"] = [discover._text_blocks(c) for c in INPUT["contents"]]
print(json.dumps(res))
`;

function anyValue(r: Rng, depth = 0): unknown {
  return r.pick([null, true, false, 0, 1, 2.5, 'x', '', ' ', 'é', [], {}, 'a b', 'q'.repeat(300), 'This session is being continued', '<tag>', '  <x', '  hi  ', ' ', ...(depth < 2 ? [[anyValue(r, depth + 1)], {k: anyValue(r, depth + 1)}] : [])]);
}

function toolInput(r: Rng) {
  const o: Record<string, unknown> = {};
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']) if (r.chance(0.2)) o[k] = r.chance(0.8) ? r.pick(['git push', '/a/b', 'x  y', '', 0, 5, null, ['a'], {a: 1}, true, 1.5]) : anyValue(r);
  if (r.chance(0.3)) o.questions = r.pick([[{question: 'Which?', options: [{label: 'A'}, {label: 'B'}]}], [{question: 'Q', options: [{label: 'A'}, {label: ''}]}],
    [{question: 5, multiSelect: true, options: [{label: 'A'}, {label: 'B'}]}], [{options: [{label: 'one'}, {label: 'two'}, {label: 'x'.repeat(60)}]}], [], [{}, {}], 'x',
    [{question: ['q'], options: [{label: 'A'}, {label: 'B'}, 5]}], [5], [{question: 'Z', options: 'x'}], [{question: 'Z', options: [{label: 'A'}, {label: 5}]}]]);
  return o;
}

function block(r: Rng): unknown {
  const t = r.int(6);
  if (t === 0) return {type: 'text', text: r.pick(['hello', ' hi ', '', '   ', 'é', 5, null, ['x']])};
  if (t === 1) return {type: 'tool_use', id: r.pick(['t1', 't2', '', null, 5]), name: r.pick(['Bash', 'AskUserQuestion', 'AskUserQuestion', '', null, 5, ['x']]), input: r.chance(0.9) ? toolInput(r) : anyValue(r)};
  if (t === 2) return {type: 'tool_result'};
  if (t === 3) return r.pick([null, 5, 'x', []]);
  return {type: r.pick(['text', 'tool_use', 'x']), text: 'z', input: toolInput(r)};
}

function content(r: Rng): unknown {
  const t = r.int(8);
  if (t === 0) return r.pick(['text', '  padded  ', '', '   ', 5, null, {a: 1}]);
  if (t === 1) return [];
  return Array.from({length: 1 + r.int(3)}, () => block(r));
}

function claudeLine(r: Rng): string {
  const t = r.pick(['assistant', 'assistant', 'user', 'user', 'summary', 'custom-title', 'ai-title', 'x', null, 5]);
  const d: Record<string, unknown> = {type: t};
  if (r.chance(0.3)) d.isSidechain = r.pick([true, false, 0, 1, null, '']);
  if (r.chance(0.3)) d.isMeta = r.pick([true, false, 1]);
  if (r.chance(0.4)) d.cwd = r.pick(['/a', '/b', '', null, 5, ['x']]);
  if (r.chance(0.8)) d.message = r.chance(0.95) ? {id: r.pick(['m1', 'm1', 'm2', '', null, 5]), content: content(r)} : r.pick([null, 5, 'x', []]);
  if (r.chance(0.3)) d.customTitle = r.pick(['Custom', '', null, 5]);
  if (r.chance(0.3)) d.aiTitle = r.pick(['AI', '', null]);
  if (r.chance(0.3)) d.summary = r.pick(['Sum', '', null, ['x']]);
  if (t === 'user' && r.chance(0.5)) d.message = {content: r.pick(['do it', '  <system>', 'This session is being continued from x', '  ', [{type: 'text', text: 'a'}, {type: 'text', text: 'b'}, {type: 'image'}], [{type: 'text'}], [{type: 'text', text: 5}], 5, null, 'x'.repeat(400)])};
  const text = JSON.stringify(d);
  return r.chance(0.05) ? r.pick(['', 'not json', '{', '[1]', '"x"', 'null', '{"type": "assistant"', text.slice(0, 10)]) : text;
}

function codexLine(r: Rng): string {
  const kind = r.pick(['event_msg', 'response_item', 'turn_context', 'x', null]);
  const p: Record<string, unknown> = {};
  p.type = r.pick(['agent_message', 'item_completed', 'task_complete', 'message', 'x', null]);
  if (r.chance(0.5)) p.message = r.pick(['hi', ' ', '', null, 5]);
  if (r.chance(0.5)) p.item = r.pick([{type: 'AgentMessage', content: [{text: 'a'}, {text: 'b'}]}, {type: 'Other'}, null, 5]);
  if (r.chance(0.5)) p.last_agent_message = r.pick(['done', '', null, 5]);
  if (r.chance(0.6)) p.role = r.pick(['user', 'assistant', 'system']);
  if (r.chance(0.6)) p.content = r.pick([[{text: 'hello'}], [{text: '<env>'}], [{text: '# AGENTS.md'}], [{text: ' q '}, {text: 'r'}], [], 'x', null, [5], [{text: 5}]]);
  if (r.chance(0.3)) p.cwd = r.pick(['/c', '', null, 5]);
  const d: Record<string, unknown> = {type: kind, payload: r.chance(0.95) ? p : r.pick([null, 5, 'x', []])};
  return JSON.stringify(d);
}

function transcriptVector() {
  const r = rng(303);
  const lines = ['', 'null', '1', '{"a":1,"a":2}', '{"a":/*c*/1}', '{"a":"x\ty"}', ' {"a": 1} ', '[1, 2', '{"a":' + '['.repeat(950) + ']'.repeat(950) + '}',
    '{"a":' + '['.repeat(100) + ']'.repeat(100) + '}', '{a:1}', "{'a':1}", '﻿{"a":1}', '{"a":1}{"b":2}', '{"a":"é"}', '{"a":-0}', '{"a":1.0}'];
  const claude = Array.from({length: 120}, () => ({lines: Array.from({length: r.int(14)}, () => claudeLine(r)), mtime: r.pick([0, 1700000000.5])}));
  const codex = Array.from({length: 120}, () => ({lines: Array.from({length: r.int(14)}, () => codexLine(r)), mtime: r.pick([0, 1700000000.5])}));
  const contents = Array.from({length: 500}, () => content(r));
  const replies: unknown[] = [];
  for (let i = 0; i < 200; i++) replies.push([r.pick(['event_msg', 'response_item', 'x', null, 5]), JSON.parse(codexLine(r)).payload ?? {}]);
  const input = {lines, claude, codex, contents, replies: replies.filter((x: any) => x[1] && typeof x[1] === 'object' && !Array.isArray(x[1]))};
  return {input, result: python(TRANSCRIPT_PROBE, input)};
}

describe('discover differential vectors', () => {
  test('process tables equal discover.py', () => check('procs.json', procsVector()));
  test('agent classification equals discover.py', () => check('agents.json', agentsVector()));
  test('transcripts equal discover.py', () => check('transcripts.json', transcriptVector()));
});
