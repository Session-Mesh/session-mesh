// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// resumeargs.py and launchplan.py against their OCaml port (ocaml/launch), on the same generated cases, compared
// byte for byte: every resumed command line, refusal message, kept option group, owner-option refusal, fresh
// launch vector, resume profile and startup snapshot. The cases are a seeded, grammar-biased walk over each
// resumable agent's option table (every option in every form: --opt, --opt=v, -Xv, -X=v, clusters, agy's
// single-dash words), unknown options, positionals and subcommands, wrapped entry points, shell strings, Codex
// -c items (board servers of this and other installations, raw output, model, hooks, TOML edge cases),
// Copilot's Mesh plugin and board configuration, Vibe's hooks directory, Claude settings (inline and files,
// with this and other installations' hooks), and the argv literals of the existing Python and TypeScript
// resume tests. Each case runs in three installations: no helper installed; helpers installed under a
// directory whose path needs shell quoting (board bridge, tracker, project context reader); and the same with
// the project context switch off.
//
// Both sides run in a scratch directory outside the repository with a fictional HOME. The OCaml side is the
// probe ocaml/launch/test/args/launch_args_probe.exe (MESH_LAUNCH_ARGS_PROBE, tests/native-probes.txt); the test
// fails without it.
//
// Known divergences are asserted, not ignored:
// - strict JSON: a Claude settings value or a Copilot board configuration that Python's json.loads accepts and
//   the OCaml decoder refuses (duplicate key, integer beyond 63 bits, 1e400, NaN, Infinity, lone surrogate) is
//   refused by OCaml, where Python merges or removes it: never kept untouched;
// - a profile argument holding U+007F: Mesh_resume_profile refuses it (its fingerprint escapes DEL);
// - limit cases (an integer beyond 63 bits or deep nesting in a Codex -c value): OCaml may refuse where Python
//   resumes, never the reverse.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const PROBE = nativeProbe('MESH_LAUNCH_ARGS_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';
const PER_KIND = Number(process.env.MESH_LAUNCH_ARGS_CASES || 1500);

const DRIVER = `
import sys, json
sys.path.insert(0, ${JSON.stringify(REPO)})
import resumeargs, launchplan, agentmcp

def tables():
    out = {}
    subs = {"gemini": resumeargs.GEMINI_SUBCOMMANDS, "vibe": resumeargs.VIBE_SUBCOMMANDS,
            "opencode": resumeargs.OPENCODE_SUBCOMMANDS, "copilot": resumeargs.COPILOT_SUBCOMMANDS,
            "codex": resumeargs.CODEX_SUBCOMMANDS, "agy": resumeargs.AGY_SUBCOMMANDS}
    for kind, spec in resumeargs._SPEC.items():
        out[kind] = {"categories": {c: sorted(n) for c, n in spec.items() if c != "restrictive"},
                     "restrictive": sorted(spec["restrictive"]), "subcommands": sorted(subs.get(kind, ()))}
    return out

def run(c):
    op = c["op"]
    if op == "resume":
        try:
            return {"ok": resumeargs.resume_argv(c["kind"], c["argv"], c["sid"])}
        except resumeargs.WeakerResume as e:
            return {"refused": str(e)}
        except RuntimeError as e:
            return {"error": "RuntimeError: " + str(e)}
    if op == "claude_args":
        try:
            return resumeargs.claude_args(c["args"])
        except RuntimeError as e:
            return {"error": "RuntimeError: " + str(e)}
    if op == "codex_args":
        return resumeargs.codex_args(c["args"])
    if op == "opencode2":
        try:
            return {"ok": resumeargs.opencode2_command(c["words"], fresh=c["fresh"])}
        except resumeargs.OpenCode2Refused as e:
            return {"refused": str(e)}
    if op == "resumed_codex_id":
        return resumeargs.resumed_codex_id(c["argv"])
    if op == "groups":
        groups, tail = resumeargs.settings_option_groups(c["kind"], c["argv"], saved=c["saved"])
        return [groups, tail]
    if op == "restriction":
        words = c["words"]
        return resumeargs._restriction(c["kind"], agentmcp.without_free_codex_config(words) if c["kind"] == "codex" else words)
    if op == "dotted":
        return agentmcp._dotted_key(c["key"])
    if op == "refusal":
        return launchplan.refusal(c["kind"], c["tokens"])
    if op == "catalogue":
        return launchplan.catalogue()
    if op == "toml":
        import tomllib, datetime
        def tag(v):
            if isinstance(v, bool): return {"b": v}
            if isinstance(v, int): return {"i": str(v)}
            if isinstance(v, float): return {"f": repr(v)}
            if isinstance(v, str): return {"s": v}
            if isinstance(v, datetime.datetime): return {"dt": v.isoformat()}
            if isinstance(v, datetime.date): return {"d": v.isoformat()}
            if isinstance(v, datetime.time): return {"t": v.isoformat()}
            if isinstance(v, list): return [tag(x) for x in v]
            return {"tbl": [[k, tag(x)] for k, x in v.items()]}
        try:
            return tag(tomllib.loads(c["text"]))
        except tomllib.TOMLDecodeError:
            return {"error": "invalid"}
        except RecursionError:
            return {"error": "recursion"}
    if op == "tables":
        return tables()
    if op == "float_repr":
        import struct
        return repr(struct.unpack(">d", bytes.fromhex(c["hex"]))[0])
    if op == "json_reads":
        try:
            json.loads(c["text"])
            return "ok"
        except ValueError:
            return "error"
        except RecursionError:
            return "recursion"
    if op == "profile":
        try:
            return {"ok": resumeargs.build_resume_profile(c["kind"], c["savedArgv"], c["conversationId"])}
        except ValueError as e:
            return {"error": str(e)}
    if op == "snapshot":
        try:
            return {"ok": resumeargs.build_resume_snapshot(c["launchers"], c["descriptors"])}
        except ValueError as e:
            return {"error": str(e)}
    raise ValueError("unknown op " + op)

sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
for line in sys.stdin:
    case = json.loads(line)
    try:
        result = run(case)
    except Exception as e:
        result = {"python_error": type(e).__name__ + ": " + str(e)}
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\\n")
`;

// A small seeded generator (mulberry32).
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-launch-args-'));
after(() => fs.rmSync(T, {recursive: true, force: true}));
const HOME = path.join(T, 'home');
const CWD = path.join(T, 'work');
const EMPTY_BIN = path.join(T, 'empty-bin');
const FULL_BIN = path.join(T, "it's a bin");
const PLUGIN = path.join(T, 'plugins', 'copilot-mesh-plugin');
const OTHER_PLUGIN = path.join(T, 'other', 'copilot-mesh-plugin');
const SID = '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b';

function setup(): void {
  for (const d of [HOME, CWD, EMPTY_BIN, FULL_BIN, path.join(PLUGIN, 'hooks'), path.join(OTHER_PLUGIN, 'hooks'),
    path.join(CWD, 'adir')]) fs.mkdirSync(d, {recursive: true});
  for (const name of ['mesh-board-mcp', 'work-mcp', 'work-read', 'mesh-event']) {
    fs.writeFileSync(path.join(FULL_BIN, name), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  }
  fs.writeFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), '{"hooks": "$MESH_EVENT_BIN"}');
  fs.writeFileSync(path.join(OTHER_PLUGIN, 'hooks', 'hooks.json'), '{"hooks": "mine"}');
  fs.writeFileSync(path.join(CWD, 'valid.json'), '{"permissions": {"deny": ["Bash"]}, "hooks": {"Stop": []}}');
  fs.writeFileSync(path.join(CWD, 'list.json'), '[1, 2]');
  fs.writeFileSync(path.join(CWD, 'broken.json'), '{"a": ');
  fs.writeFileSync(path.join(CWD, 'latin1.json'), Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x3a, 0x31, 0x7d]));
  fs.writeFileSync(path.join(CWD, 'big.json'), '{"a": "' + 'x'.repeat(1024 * 1024) + '"}');
  fs.writeFileSync(path.join(HOME, 'home.json'), '{"model": "opus", "tui": "fullscreen"}');
}

const ENVS: Record<string, NodeJS.ProcessEnv> = {
  bare: {MESH_BIN_DIR: EMPTY_BIN},
  installed: {MESH_BIN_DIR: FULL_BIN, MESH_MCP_TRACE_JOURNAL: '/trace/journal'},
  switched_off: {MESH_BIN_DIR: FULL_BIN + '/', MESH_PROJECT_HOOKS: ' Off '},
  classic_tui: {MESH_BIN_DIR: FULL_BIN, MESH_CLAUDE_TUI: 'default'},
  other_tui: {MESH_BIN_DIR: FULL_BIN, MESH_CLAUDE_TUI: 'Default'},
};

// Installations without MESH_BIN_DIR: the helpers are looked up next to agentmcp.py, then in the opam switch
// (OPAM_SWITCH_PREFIX, MESH_OPAM_SWITCH absolute or named, under OPAMROOT or ~/.opam). Compared on the fresh
// launch vectors and a few Claude and Codex resumes, which carry the helper paths.
const LOADER_ENVS: Record<string, NodeJS.ProcessEnv> = {
  default: {},
  prefix: {OPAM_SWITCH_PREFIX: path.join(T, 'prefix')},
  switch_abs: {MESH_OPAM_SWITCH: path.join(T, 'sw-link')},
  switch_opam: {MESH_OPAM_SWITCH: path.join(T, 'sw2') + '/'},
  // A symbolic link then ..: resolved in file system order (the link's parent), not lexically.
  switch_link_up: {MESH_OPAM_SWITCH: path.join(T, 'sw3-link') + '/..'},
  switch_named: {MESH_OPAM_SWITCH: 'named', OPAMROOT: path.join(T, 'root')},
  switch_home: {MESH_OPAM_SWITCH: 'named', MESH_PROJECT_HOOKS: 'no'},
  empty_values: {MESH_BIN_DIR: '', MESH_OPAM_SWITCH: '', OPAM_SWITCH_PREFIX: ''},
};

function setupLoaders(): void {
  const exe = (dir: string, names: string[]) => {
    fs.mkdirSync(dir, {recursive: true});
    for (const name of names) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n', {mode: 0o755});
  };
  exe(path.join(T, 'prefix', 'bin'), ['mesh-board-mcp', 'work-read']);
  exe(path.join(T, 'sw', 'bin'), ['mesh-board-mcp', 'work-mcp']);
  fs.symlinkSync(path.join(T, 'sw'), path.join(T, 'sw-link'));
  exe(path.join(T, 'sw2', '_opam', 'bin'), ['mesh-board-mcp', 'work-read', 'work-mcp']);
  exe(path.join(T, 'sw2', 'bin'), ['mesh-board-mcp']);
  exe(path.join(T, 'deep', 'sw3', 'bin'), ['mesh-board-mcp', 'work-mcp']);
  fs.mkdirSync(path.join(T, 'deep', 'sw3', 'inner'), {recursive: true});
  fs.symlinkSync(path.join(T, 'deep', 'sw3', 'inner'), path.join(T, 'sw3-link'));
  exe(path.join(T, 'root', 'named', 'bin'), ['mesh-board-mcp']);
  exe(path.join(HOME, '.opam', 'named', 'bin'), ['mesh-board-mcp', 'work-read']);
  fs.writeFileSync(path.join(HOME, '.opam', 'named', 'bin', 'work-mcp'), 'not executable\n', {mode: 0o644});
}

const LOADER_CASES: Record<string, unknown>[] = [
  {op: 'catalogue'},
  ...[['claude'], ['claude', '--settings', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/old/bin/x-event claude"}]}]}}'],
    ['codex', '-m', 'o3'], ['codex', 'exec', 'x']].map(argv => ({op: 'resume', kind: argv[0], argv, sid: SID})),
  {op: 'claude_args', args: []},
];

function run(command: string, args: string[], cases: unknown[], env: NodeJS.ProcessEnv): string[] {
  const result = spawnSync(command, args, {
    cwd: CWD, input: cases.map(c => JSON.stringify(c)).join('\n') + '\n', encoding: 'utf8', maxBuffer: 1 << 30,
    env: {PATH: process.env.PATH, HOME, LANG: 'C.UTF-8', ...env},
  });
  assert.equal(result.status, 0, `${command} failed: ${result.stderr}`);
  const lines = result.stdout.split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, cases.length);
  return lines;
}

const KINDS = ['claude', 'codex', 'opencode', 'gemini', 'agy', 'copilot', 'vibe'];
const PRESETS = ['claude', 'codex', 'codex-yolo', 'opencode', 'agy', 'copilot', 'gemini', 'pi', 'vibe'];

type Tables = Record<string, {categories: Record<string, string[]>; restrictive: string[]; subcommands: string[]}>;

// The named string-list constants of tests/test_resumeargs.py (BOARD_ESCAPES, QUOTED_TOOLS...).
function namedLists(): Record<string, string[]> {
  const py = spawnSync(PYTHON, ['-I', '-c', `
import ast, json, sys
out = {}
for node in ast.parse(open(sys.argv[1], encoding="utf-8").read()).body:
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        try:
            value = ast.literal_eval(node.value)
        except ValueError:
            continue
        if isinstance(value, list) and value and all(isinstance(v, str) for v in value):
            out[node.targets[0].id] = value
print(json.dumps(out))`, path.join(REPO, 'tests', 'test_resumeargs.py')], {encoding: 'utf8', cwd: T});
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout);
}

// The argv literals of the existing resume tests: string-list literals of the Python tests, and the
// single-quoted string arrays of the TypeScript ones.
function harvested(): string[][] {
  const out: string[][] = [];
  const py = spawnSync(PYTHON, ['-I', '-c', `
import ast, json, sys
lists = []
for name in sys.argv[1:]:
    for node in ast.walk(ast.parse(open(name, encoding="utf-8").read())):
        if isinstance(node, ast.List) and node.elts and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in node.elts):
            lists.append([e.value for e in node.elts])
print(json.dumps(lists))`, ...['test_resumeargs.py', 'test_resumeargs_wrapped.py', 'test_resumeargs_socket.py',
    'test_launchplan.py'].map(f => path.join(REPO, 'tests', f))], {encoding: 'utf8', cwd: T});
  assert.equal(py.status, 0, py.stderr);
  out.push(...JSON.parse(py.stdout));
  const literal = /\[(?:\s*'(?:[^'\\\n]|\\.)*'\s*,?)+\s*\]/g;
  for (const f of ['gemini-resume', 'opencode-resume', 'vibe-resume', 'agy-config-resume', 'copilot-resume']) {
    const text = fs.readFileSync(path.join(REPO, 'tests', `${f}.test.ts`), 'utf8');
    for (const m of text.matchAll(literal)) {
      try { out.push(new Function(`return ${m[0]};`)() as string[]); } catch { /* not a plain literal */ }
    }
  }
  return out;
}

const CODEX_ITEMS = [
  'tui.raw_output_mode=true', ' tui . raw_output_mode = true', '"tui".raw_output_mode=1', "tui.'raw_output_mode'=x",
  'model="o3"', 'model=o3', ' model =x', 'approval_policy="never"', 'sandbox_mode="read-only"', 'profile=x',
  'mcp_servers.mesh-board.command="/x"', 'mcp_servers.mesh-board.enabled=false', 'mcp_servers.mesh-board.enabled=0',
  'mcp_servers.mesh-board.tools.t.approval_mode="prompt"', 'mcp_servers.mesh-board.tools.t.approval_mode="approve"',
  'mcp_servers.mesh-board.disabled_tools=["a"]', 'mcp_servers.mesh-board.default_tools_approval_mode="writes"',
  'mcp_servers.mesh-work={enabled=false, env={X="1"}}', 'mcp_servers.mesh-work.env={X="1"}',
  'mcp_servers.old-board.command="/x/old-board-mcp"', 'mcp_servers.old-board.env_vars=["OLD_SESSION_TOKEN"]',
  'mcp_servers.old-board.args=[]', 'mcp_servers.old-board.cwd="/w"', 'mcp_servers.my-board.command="my-board-mcp"',
  'mcp_servers={mesh-board={enabled=false},other={command="x"}}', 'mcp_servers={old-board={command="/a/old-board-mcp"}}',
  'mcp_servers={}', 'mcp_servers={mesh-board={command="/b"}}',
  'mcp_servers.x-board={command="opam",args=["exec","--switch=/s","--","x-board-mcp"]}',
  'mcp_servers.x-board={command="opam",args=["exec","--switch=rel","--","x-board-mcp"]}',
  'hooks.SessionStart=[{hooks=[{type="command",command="/r/work-read context --format codex",timeout=5}]}]',
  '[tui]\nraw_output_mode=true', 'a.b.c=1979-05-27T07:32:00Z', 'mcp_servers.y={a=1.5e3,b=inf,c=[1,2],d={e="f"}}',
  'model\n=x', 'tui.raw_output_mode=true\u0001', 'mcp_servers.mesh-board.tools."a=b".approval_mode="prompt"',
  "mcp_servers.'q'.command='/z/q'", 'mcp_servers."a.b".command="/c/a.b-mcp"', 'mcp_servers.a.b.c',
  'mcp_servers.t={d=1979-05-27, t=07:32:00.123, x=0x_1}', 'mcp_servers.u = """multi\nline"""', 'x=[1,]', 'x={a=1,}',
  'mcp_servers.v={a.b=1, a.c=2}', 'mcp_servers.w={a=1, a.b=2}', 'tui.raw_output_mode', '=x', '"=x', "'tui'=1",
  'mcp_servers.old-board={command="/q/old-board-mcp",env_vars=["X_SESSION_TOKEN"]}',
  'mcp_servers.old-board={command="/q/old-board-mcp",env_vars=["X"]}',
];
const LIMIT_ITEMS = ['mcp_servers.big=99999999999999999999999', 'mcp_servers.deep=' + '['.repeat(150) + ']'.repeat(150)];

const SETTINGS_EVENTS = ['PreToolUse', 'Stop', 'SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Other'];
const STATE_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'StopFailure'];

function quote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;
}

function makeGen(seed: number, tables: Tables, extra: string[][]) {
  const r = rng(seed);
  const pick = <X>(xs: X[]): X => xs[Math.floor(r() * xs.length)];
  const chance = (p: number) => r() < p;
  const helpers = [path.join(EMPTY_BIN, 'mesh-event'), path.join(FULL_BIN, 'mesh-event')];

  function hook(): unknown {
    const command = pick([...helpers.map(h => `${quote(h)} claude`), ...helpers.map(h => `${h} claude`),
      '/srv/old/bin/old-event claude', '/srv/old/bin/-event claude', '/nobin/x-event claude', 'rel/x-event claude',
      '/r/work-read context --format claude', '/r/work-read context --format codex', 'echo hi', "'unterminated",
      '/a/bin/y-event  claude', `${quote(path.join(FULL_BIN, 'work-read'))} context --format claude`]);
    return chance(0.9) ? {type: 'command', command, timeout: pick([5, 1.5, 60])} : {type: 'prompt', prompt: 'x'};
  }
  function settings(): unknown {
    const hooks: Record<string, unknown> = {};
    if (chance(0.3)) for (const e of STATE_EVENTS) hooks[e] = [{hooks: [{type: 'command', command: '/srv/old/bin/old-event claude'}]}];
    for (let i = Math.floor(r() * 4); i > 0; i--) {
      const e = pick(SETTINGS_EVENTS);
      hooks[e] = chance(0.1) ? pick([null, 'x', {}]) : Array.from({length: 1 + Math.floor(r() * 3)}, () =>
        chance(0.85) ? {matcher: pick(['', 'Bash', 'é']), hooks: Array.from({length: Math.floor(r() * 3)}, hook)} : pick([1, 'g', {hooks: 'x'}]));
    }
    const out: Record<string, unknown> = {};
    if (chance(0.5)) out.permissions = {deny: ['Bash'], n: '__FLOAT__'};
    if (chance(0.8)) out.hooks = chance(0.1) ? pick([null, [], 'x']) : hooks;
    if (chance(0.3)) out.tui = pick(['fullscreen', null, 1]);
    if (chance(0.2)) out['clé'] = 'vé \u007f"\\';
    return out;
  }
  function settingsValue(): string {
    return pick([JSON.stringify(settings()), JSON.stringify(settings(), null, 2), ' ' + JSON.stringify(settings()),
      ' ' + JSON.stringify(settings()), 'valid.json', 'list.json', 'broken.json', 'latin1.json', 'big.json', 'adir',
      'missing.json', '~/home.json', `${CWD}/valid.json`, 'valid.json/', './/valid.json', '[1]', '{bad', '']);
  }
  const VALUES = ['x', 'plan', 'opus', '-x', 'on', 'off', 'true', 'false', '', 'a b', '/abs/path', 'rel/p', 'é',
    '--model', '--settings', '--dangerously-bypass-hook-trust', '--no-alt-screen', 'resume', SID, 'mesh-vibe-hooks/abc',
    '/x/mesh-vibe-hooks/', '/x/mesh-vibe-hooks/l1/.', 'mesh-vibe-hooks', PLUGIN, PLUGIN + '/', OTHER_PLUGIN,
    '{"mcpServers":{"mesh-board":{"command":"/b"}}}', '{"mcpServers":{"mesh-board":{},"other":{}}}', '{"mcpServers":{}}',
    'never', 'danger-full-access', 'bypassPermissions', '-', '--'];

  function optionWords(kind: string): string[] {
    const t = tables[kind];
    const names = [...Object.values(t.categories).flat(), ...t.restrictive];
    const name = pick(names);
    const value = pick(VALUES);
    if (kind === 'codex' && chance(0.3)) {
      const item = pick(chance(0.03) ? LIMIT_ITEMS : CODEX_ITEMS);
      return pick([['-c', item], ['--config', item], [`--config=${item}`], [`-c=${item}`], [`-c${item}`]]);
    }
    if (kind === 'claude' && chance(0.12)) return pick([['--settings', settingsValue()], [`--settings=${settingsValue()}`]]);
    if (kind === 'agy' && name.startsWith('--') && chance(0.4)) {
      const short = '-' + name.slice(2);
      return pick([[short], [short, value], [`${short}=${value}`]]);
    }
    const short = name.length === 2 && name[0] === '-' && name[1] !== '-';
    const forms: string[][] = [[name], [name, value], [`${name}=${value}`], [name, value, pick(VALUES)]];
    if (short) {
      const shorts = names.filter(n => n.length === 2 && n !== '--');
      forms.push([`${name}${value}`], [`${name}=${value}`], [`${name}${pick(shorts).slice(1)}`],
        [`${name}${pick(shorts).slice(1)}${pick(shorts).slice(1)}`]);
    }
    return pick(forms);
  }
  function word(kind: string): string[] {
    const t = tables[kind];
    const x = r();
    if (x < 0.62) return optionWords(kind);
    if (x < 0.72) return [pick(['fix the bug', 'hi', SID, 'resume', 'run', 'exec', 'e', 'mcp', '-', '--', 'é', 'plan'])];
    if (x < 0.8 && t.subcommands.length) return [pick(t.subcommands)];
    if (x < 0.9) return [pick(['--zzz', '-Z', '--frobnicate=1', '-é', '-pé', '--é', '-cp', '-pc', '-phello', '-vhp', '-p', '--prompt=x',
      '--prompt-file', '--acp', '-pfoo', '-sandbox', '-mode=plan', '-p=x', '-ch'])];
    return [pick(VALUES)];
  }
  function args(kind: string): string[] {
    const out: string[] = [];
    for (let n = Math.floor(r() * 7); n > 0; n--) out.push(...word(kind));
    return out;
  }
  function entry(kind: string): string[] {
    const node: Record<string, string> = {
      claude: '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', codex: '/usr/lib/node_modules/@openai/codex/bin/codex.js',
      opencode: '/usr/lib/node_modules/opencode-ai/bin/opencode', gemini: '/usr/lib/node_modules/@google/gemini-cli/bundle/gemini.js'};
    const pkg: Record<string, string> = {claude: '@anthropic-ai/claude-code', codex: '@openai/codex', opencode: 'opencode-ai',
      gemini: '@google/gemini-cli'};
    const shapes: string[][] = [[kind], [kind], [kind], [`/usr/local/bin/${kind}`], [`./${kind}`]];
    if (node[kind]) shapes.push(['node', node[kind]], ['nodejs', node[kind]], ['node', 'rel/' + node[kind]]);
    if (pkg[kind]) shapes.push(['npx', '-y', pkg[kind]], ['bunx', `${pkg[kind]}@1.2.3`], ['npx', '--yes', '-y', `${pkg[kind]}@`],
      ['npx', `${pkg[kind]}@1.2+3`]);
    if (kind === 'claude') shapes.push(['/h/.local/share/claude/versions/2.1.283'], ['/h/claude/versions/٢.١.٣'],
      ['claude/versions/2.1.2'], ['/h/claude/versions/2.1']);
    if (kind === 'vibe') shapes.push(['vibe-rs'], ['/opt/vibe-rs']);
    if (kind === 'gemini') shapes.push(['node', '--max-old-space-size=8', '/usr/lib/bin/gemini'], ['node', '/x/gemini.js']);
    shapes.push(['env', kind], ['/usr/bin/script.sh'], ['npx', 'other-pkg'], ['node', '/x/other.js'], ['sudo', kind]);
    return pick(shapes);
  }
  function shellString(words: string[]): string {
    const x = r();
    if (x < 0.6) return words.map(quote).join(' ');
    if (x < 0.85) return words.join(' ');
    return words.map(quote).join(' ') + pick([" 'open", ' "x', ' \\']);
  }
  function argv(kind: string): string[] {
    const x = r();
    if (x < 0.06 && extra.length) {
      const lit = pick(extra);
      return chance(0.5) ? lit : [kind, ...lit];
    }
    const inner = [...entry(kind), ...args(kind)];
    if (x < 0.8) return inner;
    if (x < 0.9) {
      const sh = pick([['sh', '-c'], ['bash', '-lc'], ['/bin/zsh', '-ic'], ['bash', '-l', '-c'], ['dash', '-x']]);
      return [...sh, shellString(inner), ...(chance(0.3) ? ['arg0', 'two words'] : [])];
    }
    if (x < 0.95) return ['bash', '--login', '-c', shellString(inner)];
    return ['env', 'A=1', ...inner.slice(0, 1), shellString(inner.slice(1)), ...args(kind)];
  }
  function tokens(preset: string): string[] {
    const agent = preset === 'codex-yolo' ? 'codex' : preset;
    const names = ['--yolo', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
      '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '-a', '--ask-for-approval', '-s', '--sandbox',
      '--permission-mode', '-c', '--config', '--session-id', '--continue', '--resume', '-r', '--fork-session', '--session',
      '--session-dir', '--fork', '--session-file', '--conversation', '--connect', '--model', '-m', '--zz'];
    const values = ['never', 'danger-full-access', 'bypassPermissions', 'approval_policy=never', ' "approval_policy" = "never" ',
      "sandbox_mode='danger-full-access'", 'sandbox=read-only', 'sandbox=danger-full-access', ' "sandbox" = "danger-full-access" ',
      "sandbox='danger-full-access'", 'sandbox_mode=danger-full-access', 'sandbox_mode=read-only', 'sandbox=workspace-write',
      'approval_policy="on-request"', "ask_for_approval='never'", 'sandbox=danger-full-access ',
      'ask_for_approval=never', 'model=o3', 'x', '', '-x',
      'resume', 'exec', 'session', 'export', 'on-request', 'é'];
    const out: string[] = [];
    for (let n = Math.floor(r() * 6); n > 0; n--) {
      const name = pick(names);
      const v = pick(values);
      out.push(...pick([[name], [name, v], [`${name}=${v}`], [`${name}${v}`], [v], [`-c${v}`]]));
    }
    if (agent === 'codex' && chance(0.1)) out.push(pick(['review', 'mcp-server', 'app-server']));
    return out;
  }
  // Board servers composed over several -c items, after an unknown option: what Codex's restriction scan
  // reads once the configuration that restricts nothing is set aside.
  function bundle(named: Record<string, string[]>): string[] {
    const items = [...(named.BOARD_ESCAPES || []), ...(named.BOARD_RESTRICTIONS || []), ...(named.BOARD_NON_RESTRICTIONS || []),
      'command="/x/old-board-mcp"', 'command="/x/myboard-mcp"', 'command="/x/-board-mcp"', 'args=[]', 'env_vars=["OLD_SESSION_TOKEN"]',
      'env_vars=["X"]', 'env_vars="OLD_SESSION_TOKEN"', 'command="opam"', 'args=["exec","--switch=/s","--","myboard-mcp"]',
      'args=["exec","--switch=/s","--","old-board-mcp"]',
      ...(named.QUOTED_TOOLS || []).map(t => `tools.${JSON.stringify(t)}.approval_mode=${pick(['"prompt"', '"writes"', '"approve"'])}`)];
    const out: string[] = [];
    for (let n = 2 + Math.floor(r() * 3); n > 0; n--) {
      const name = pick(['mesh-board', 'mesh-work', 'old-board', 'x-board', 'other', '"mesh-board"', "'old-board'", 'myboard',
        '-board', 'old-board-x']);
      const item = chance(0.1) ? pick(named.OLD_BOARD || ['model=x']) : `mcp_servers.${name}.${pick(items)}`;
      out.push(...pick([['-c', item], ['--config', item], [`-c${item}`], [`--config=${item}`]]));
    }
    if (chance(0.2)) out.push('-c', pick(['sandbox_mode="read-only"', 'model="x"', 'tui.raw_output_mode=true']));
    return out;
  }
  function tomlString(): string {
    const parts = ['a', 'é', '\\n', '\\t', '\\"', '\\\\', '\\u00e9', '\\U0001F600', '\\uD800', '\\x', ' ', '#', '=', '\t', '.', "'"];
    const body = Array.from({length: Math.floor(r() * 4)}, () => pick(parts)).join('');
    return pick([`"${body}"`, `'${body.replaceAll("'", '')}'`, `"""\n${body}\\\n  x"""`, `'''${body}'''`, '"""a""""', "''''a'''",
      `"${body}`, '"\u0001"', '"\u007f"']);
  }
  function tomlValue(depth: number): string {
    const x = r();
    if (x < 0.15) return tomlString();
    if (x < 0.3) return pick(['0', '+1', '-0', '1_000', '1__0', '_1', '01', '0x1F', '0xdead_beef', '0o17', '0b101', '0x', '0X1',
      '9223372036854775807', '4611686018427387903', '4611686018427387904', '99999999999999999999', '-17', '0xffffffffffff']);
    if (x < 0.42) return pick(['1.0', '1e5', '1E+5', '-1.5e-3', '1.', '.5', '1e', '1_0.0_1', 'inf', '-inf', '+nan', 'nan',
      '1.7976931348623157e309', '6.02e23', '0.1', '1e-400', '3.0e16']);
    if (x < 0.48) return pick(['true', 'false', 'True', 'tru']);
    if (x < 0.62) return pick(['1979-05-27T07:32:00Z', '1979-05-27 07:32:00.999999-07:00', '1979-05-27T07:32:00.1234567',
      '1979-05-27', '07:32:00', '1979-02-29', '2000-02-29T00:00:00', '1979-13-01', '1979-05-27T24:00:00', '0000-01-01',
      '1979-05-27t07:32:00z', '1979-05-27T07:32', '1979-05-27T07:32:00+23:59', '1979-05-27T07:32:00+24:00', '1979-05-27T07:32:00.5',
      '1979-05-27T08:32:00+01:00']);
    if (x < 0.82 && depth < 3) {
      const items = Array.from({length: Math.floor(r() * 4)}, () => tomlValue(depth + 1));
      return '[' + items.join(pick([',', ', ', ',\n', ' ,# c\n'])) + pick(['', ',', ' ', '\n']) + ']';
    }
    if (depth < 3) {
      const key = () => pick(['a', 'b', '"q k"', "'l'", 'a.b', 'a . c', 'é', '"é"', '1', 'x-y', '""']);
      const pairs = Array.from({length: Math.floor(r() * 4)}, () => `${key()} = ${tomlValue(depth + 1)}`);
      return '{' + pairs.join(pick([', ', ',', ',\n'])) + pick(['', ',', ' ']) + '}';
    }
    return '1';
  }
  function tomlDoc(): string {
    const x = r();
    let text: string;
    if (x < 0.6) text = 'value = ' + tomlValue(0);
    else if (x < 0.8) text = pick(['[a]\nb = 1\n[a.c]\nd = 2', '[[x]]\ny = 1\n[[x]]\ny = 2', 'a.b = 1\n[a]\nc = 2', '[a]\n[a]',
      'a = {b = 1}\n[a.c]', 'a = []\n[[a]]', '[x.y]\n[x]\ny = 1', 'x = 1 # c\r\ny = 2', 'a.b.c = 1\na.b.d = 2\na.e = 3',
      '[t]\nraw_output_mode = 0', 'k = 0\n[k]', ' "a" . \'b\' = 0', '[[a]]\n[a.b]\nc = 1\n[[a]]\n[a.b]\nc = 2',
      '[a.b]\n[a]\nb = 1', 'a = 1\na = 2', 'x = [ 1, [ {y = 2} ] ]\n[x]', '[[t]]\n[t.u]\n[[t]]\nv = 1']);
    else text = `${pick(['tui.raw_output_mode', '"tui".raw_output_mode', "mcp_servers.'x'", 'a.b', '[a]\nb'])} = 0`;
    if (chance(0.15)) {
      const i = Math.floor(r() * (text.length + 1));
      text = chance(0.5) ? text.slice(0, i) + text.slice(i + 1)
        : text.slice(0, i) + pick(['"', "'", '[', ']', '{', '}', ',', '\n', '=', '.', '#', ' ']) + text.slice(i);
    }
    return text;
  }
  return {pick, chance, r, argv, args, settingsValue, tokens, word, bundle, tomlDoc};
}

function cases(tables: Tables, extra: string[][], named: Record<string, string[]>): {cases: Record<string, unknown>[]; tags: string[]} {
  const g = makeGen(20261129, tables, extra);
  const out: Record<string, unknown>[] = [];
  const tags: string[] = [];
  const add = (c: Record<string, unknown>, tag = '') => { out.push(c); tags.push(tag); };
  add({op: 'tables'});
  add({op: 'catalogue'});
  for (const kind of KINDS) {
    for (let i = 0; i < PER_KIND; i++) {
      const argv = g.argv(kind);
      const limit = argv.some(w => LIMIT_ITEMS.some(item => w.includes(item.slice(0, 15)))) ? 'limit' : '';
      add({op: 'resume', kind, argv, sid: g.chance(0.95) ? SID : g.pick(['x', '', 'é', '-r'])}, limit);
    }
    for (let i = 0; i < PER_KIND / 5; i++) {
      const words = g.args(kind);
      add({op: 'restriction', kind, words}, words.some(w => LIMIT_ITEMS.some(item => w.includes(item.slice(0, 15)))) ? 'limit' : '');
      add({op: 'groups', kind, argv: g.argv(kind), saved: g.chance(0.5)});
    }
    for (const lit of extra) add({op: 'resume', kind, argv: lit, sid: SID});
  }
  for (let i = 0; i < 500; i++) {
    const args = g.args('claude');
    add({op: 'claude_args', args: g.chance(0.6) ? [...args, '--settings', g.settingsValue()] : args});
    add({op: 'codex_args', args: g.args('codex')});
    add({op: 'opencode2', words: [g.pick(['opencode', '/bin/opencode', 'oc']), ...g.args('opencode'),
      ...(g.chance(0.3) ? [g.pick(['--standalone', '--standalone=1', '--server', '--auto=1', '--model', '-m=x', '--replay-limit'])] : [])],
    fresh: g.chance(0.5)});
    add({op: 'resumed_codex_id', argv: g.argv('codex')});
    add({op: 'dotted', key: g.pick(CODEX_ITEMS).split('=')[0] + g.pick(['', '.x', ' . "y z"', "'", '"', '\n[a]\nb', '.é'])});
  }
  for (let i = 0; i < 1500; i++) {
    const words = g.bundle(named);
    add({op: 'restriction', kind: 'codex', words});
    add({op: 'resume', kind: 'codex', argv: ['codex', ...g.args('codex').filter(w => !w.startsWith('--z')), '--zz', ...words], sid: SID});
  }
  for (let i = 0; i < 4000; i++) add({op: 'toml', text: g.tomlDoc()}, 'toml');
  // Prefixed integers up to OCaml's max_int (2^62 - 1) are read, compared exactly.
  for (const text of ['x=0x1000000000000000', 'x=0x3FFFFFFFFFFFFFFF', 'x=0x0003fff_ffff_ffff_ffff', 'x=0o377777777777777777777',
    `x=0b1${'1'.repeat(61)}`, 'x=-0x1']) add({op: 'toml', text});
  // Fixed cases for each declared divergence and rare error.
  add({op: 'claude_args', args: ['--settings', '~nosuchuser-zz/x.json']});
  add({op: 'resume', kind: 'claude', argv: ['claude', '--settings=~nosuchuser-zz/x.json'], sid: SID});
  add({op: 'restriction', kind: 'codex', words: ['-c', 'mcp_servers.mesh-board.x=99999999999999999999']}, 'limit');
  add({op: 'resume', kind: 'codex', argv: ['codex', '--zz', '-c', 'mcp_servers.mesh-board.x=99999999999999999999'], sid: SID}, 'limit');
  for (const preset of PRESETS) for (let i = 0; i < 1000; i++) add({op: 'refusal', kind: preset, tokens: g.tokens(preset)});
  const sids = [SID, '00000000-0000-0000-0000-000000000000', SID.toUpperCase(), `{${SID}}`, 'x', 7, null];
  for (let i = 0; i < 600; i++) {
    const kind = g.pick(['claude', 'codex', 'claude', 'codex', 'opencode', 7]);
    const saved = g.chance(0.9) ? g.argv(typeof kind === 'string' && KINDS.includes(kind) ? kind : 'claude')
      : g.pick([[], 'claude', ['claude', 'a\u0000b'], ['claude', 'x'.repeat(16385)], Array(257).fill('claude'), ['claude', 3]]);
    const del = Array.isArray(saved) && saved.some(w => typeof w === 'string' && w.includes('\u007f'));
    add({op: 'profile', kind, savedArgv: saved, conversationId: g.chance(0.85) ? SID : g.pick(sids)}, del ? 'del' : '');
  }
  for (let i = 0; i < 150; i++) {
    const n = Math.floor(g.r() * 4);
    const descriptors = Array.from({length: n}, (_, k) => {
      const d: Record<string, unknown> = {
        source: g.pick(['local', 'é', 'a\u0000', 'x'.repeat(2049)]), receipt: g.pick([
          'a'.repeat(64) + ':1' + '0'.repeat(14) + String(k), 'a'.repeat(64) + ':0' + '0'.repeat(15), 'a'.repeat(64) + ':8' + '1'.repeat(15),
          'A'.repeat(64) + ':1' + '1'.repeat(15), 'a'.repeat(64) + ':1' + '1'.repeat(15)]),
        cwd: g.pick(['/w', 'rel', '/é']), kind: g.pick(['claude', 'codex', 'gemini']),
        conversationId: SID, savedArgv: g.pick([['claude', '--model', 'opus'], ['codex', '-m', 'o3'], ['claude', '--zz']]),
      };
      if (g.chance(0.05)) delete d.cwd;
      return d;
    });
    const launchers = g.pick([{claude: {exe: '/c'}, codex: {exe: '/x', n: 1.5}}, {claude: {}}, {codex: []}, {other: 1}, []]);
    add({op: 'snapshot', launchers, descriptors: g.chance(0.95) ? descriptors : Array(201).fill(descriptors[0] ?? {})});
  }
  // An argument holding U+007F: Python builds the profile, Mesh_resume_profile does not admit it.
  for (const word of ['a\u007fb', '\u007f']) {
    add({op: 'profile', kind: 'claude', savedArgv: ['claude', '--model', word], conversationId: SID}, 'del');
    add({op: 'profile', kind: 'codex', savedArgv: ['codex', '-m', word], conversationId: SID}, 'del');
  }
  // Values Python's json.loads accepts and the strict decoder refuses: OCaml refuses the command.
  for (const value of ['{"a":1,"a":2}', '{"n":12345678901234567890}', '{"n":1e400}', '{"n":NaN}', ' {"n":-Infinity}',
    '{"s":"\\ud800"}', '{"n":4611686018427387904}']) {
    add({op: 'claude_args', args: ['--model', 'opus', '--settings', value]}, 'strict');
    add({op: 'resume', kind: 'claude', argv: ['claude', '--settings', value], sid: SID}, 'strict');
  }
  for (const value of ['{"mcpServers":{"mesh-board":{"command":"/a/bin/mesh-board-mcp"},"mesh-board":{"command":"/other/bin/mesh-board-mcp","env":{"MESH_PORT":"9999"}}}}',
    '{"mcpServers":{"mesh-work":{"command":"/a/bin/work-mcp","n":4611686018427387904}}}', ' {"mcpServers":{"mesh-board":{"t":NaN}}}',
    '{"mcpServers":{"mesh-board":{"t":Infinity}}}', '{"mcpServers":{"mesh-board":{"s":"\\ud800"}}}', '{"mcpServers":{"mesh-board":{"n":1e400}}}']) {
    add({op: 'resume', kind: 'copilot', argv: ['copilot', '--additional-mcp-config', value], sid: SID}, 'strict');
    add({op: 'resume', kind: 'copilot', argv: ['copilot', `--additional-mcp-config=${value}`, '--deny-tool', 'shell'], sid: SID}, 'strict');
  }
  // The same values before a syntax error: Python's json.loads raises, and both keep the words (compared exactly).
  for (const value of ['{"a":1,"a"}', '{"a":1,"a":2 x}', '{"n":NaN,}', '{"n":1e400 1}', '{"n":4611686018427387904',
    '{"s":"\\ud800"]', '{"s":"\\ud800\\u0041",']) {
    add({op: 'claude_args', args: ['--model', 'opus', '--settings', value]});
    add({op: 'resume', kind: 'claude', argv: ['claude', '--settings', value], sid: SID});
  }
  for (const value of ['{"mcpServers":{"mesh-board":{"t":NaN}}} x', '{"mcpServers":{"mesh-board":{},"mesh-board":{}}']) {
    add({op: 'resume', kind: 'copilot', argv: ['copilot', '--additional-mcp-config', value], sid: SID});
  }
  // repr(float) for every power of two (the rounding interval below one is asymmetric) and random bit patterns.
  const bits = new DataView(new ArrayBuffer(8));
  const floatHex = (f: number): string => { bits.setFloat64(0, f); return Buffer.from(bits.buffer).toString('hex'); };
  for (let e = -1074; e <= 1023; e++) add({op: 'float_repr', hex: floatHex(2 ** e)});
  const fr = rng(335);
  for (let i = 0; i < 3000; i++) {
    bits.setUint32(0, Math.floor(fr() * 2 ** 32));
    bits.setUint32(4, Math.floor(fr() * 2 ** 32));
    if (Number.isFinite(bits.getFloat64(0))) add({op: 'float_repr', hex: Buffer.from(bits.buffer).toString('hex')});
  }
  // json.loads against the strict decoder: 'error' (Python raises) exactly when OCaml finds a syntax error.
  const jr = rng(8259);
  const jpick = <T,>(l: T[]): T => l[Math.floor(jr() * l.length)];
  const scalars = ['1', '-0', '"a"', 'NaN', '-Infinity', 'Infinity', '-NaN', '1e400', '-1e400', '1.', '1e5',
    '123456789012345678901234567890', '4611686018427387903', '4611686018427387904', '"\\ud800"', '"\\udc00x"',
    '"\\ud800\\u0041"', '"\\ud800\\ud800"', '"\\ud800\\uzzzz"', '"\\ud83d\\ude00"', 'null', 'true', '[]', '{}'];
  const jvalue = (depth: number): string => {
    if (depth > 2 || jr() < 0.4) return jpick(scalars);
    if (jr() < 0.5) return `[${Array.from({length: Math.floor(jr() * 3)}, () => jvalue(depth + 1)).join(',')}]`;
    return `{${Array.from({length: Math.floor(jr() * 3)}, () => `"${jpick(['a', 'b'])}":${jvalue(depth + 1)}`).join(',')}}`;
  };
  for (let i = 0; i < 3000; i++) {
    let text = jvalue(0);
    const damage = jr();
    if (damage < 0.15) text += jpick([' x', ',', '}', ']', ' 1']);
    else if (damage < 0.3) text = text.slice(0, Math.floor(jr() * text.length));
    else if (damage < 0.4) text = text.replace(':', '');
    add({op: 'json_reads', text}, 'jsonreads');
  }
  for (const n of [512, 513]) {
    add({op: 'json_reads', text: '['.repeat(n) + '0' + ']'.repeat(n)}, 'jsonreads');
    add({op: 'json_reads', text: '{"k":'.repeat(n) + '0' + '}'.repeat(n)}, 'jsonreads');
  }
  return {cases: out, tags};
}

test('resumeargs and launchplan: the OCaml port answers byte for byte as Python', () => {
  setup();
  const extra = harvested().filter(l => l.length > 0 && l.length < 40);
  const tableLines = run(PYTHON, ['-I', '-c', DRIVER], [{op: 'tables'}], ENVS.bare);
  const tables: Tables = JSON.parse(tableLines[0]);
  const {cases: all, tags} = cases(tables, extra, namedLists());
  const counts: Record<string, number> = {};
  for (const [envName, env] of Object.entries(ENVS)) {
    const py = run(PYTHON, ['-I', '-c', DRIVER], all, env);
    const ml = run(PROBE, [REPO], all, env);
    const mismatches: string[] = [];
    all.forEach((c, i) => {
      const op = String((c as {op: string}).op);
      const key = `${op}:${tags[i] || 'same'}`;
      counts[key] = (counts[key] || 0) + 1;
      if (op === 'resume' || op === 'profile' || op === 'snapshot' || op === 'opencode2') {
        const outcome = `${op}:${py[i].startsWith('{"ok"') ? 'ok' : 'refused'}`;
        counts[outcome] = (counts[outcome] || 0) + 1;
      }
      if (op === 'restriction' || op === 'toml') {
        const outcome = `${op}:${py[i] === 'null' || py[i].startsWith('{"error"') ? 'none' : 'some'}`;
        counts[outcome] = (counts[outcome] || 0) + 1;
      }
      if (py[i].includes('python_error')) counts.python_error = (counts.python_error || 0) + 1;
      if (tags[i] === 'strict') {
        // Refused even when the output equals Python's.
        const m = JSON.parse(ml[i]);
        assert.ok(m && typeof m === 'object' && !Array.isArray(m) && typeof m.refused === 'string',
          `strict JSON must refuse: ${ml[i]}`);
        counts.strict_divergence = (counts.strict_divergence || 0) + 1;
        return;
      }
      if (tags[i] === 'jsonreads') {
        const outcome = `jsonreads:${JSON.parse(py[i])}:${JSON.parse(ml[i])}`;
        counts[outcome] = (counts[outcome] || 0) + 1;
      }
      if (py[i] === ml[i]) return;
      const p = JSON.parse(py[i]);
      const m = JSON.parse(ml[i]);
      // Python reads the text, the strict decoder refuses it; or nesting beyond 512 (Python's limit is higher).
      if (tags[i] === 'jsonreads' && ((p === 'ok' && m === 'strict') || m === 'deep')) return;
      if (tags[i] === 'del' && m.error === 'resume profile not admitted' && p.ok) {
        counts.del_divergence = (counts.del_divergence || 0) + 1;
        return;
      }
      if (tags[i] === 'toml' && m.error === 'unsupported' && p.error !== 'invalid'
          && /\d{19,}|0[xob][0-9a-fA-F_]{12,}|46116860184273879/.test(String((c as {text: string}).text))) {
        counts.toml_unsupported = (counts.toml_unsupported || 0) + 1;
        return;
      }
      if (tags[i] === 'limit' && ((op === 'resume' && m.refused && (p.ok || p.refused || p.python_error))
          || (op === 'restriction' && m !== null && (p === null || typeof p === 'string' || p.python_error)))) {
        counts.limit_refuses_more = (counts.limit_refuses_more || 0) + 1;
        return;
      }
      mismatches.push(`${envName} #${i} ${JSON.stringify(c).slice(0, 600)}\n  python: ${py[i].slice(0, 600)}\n  ocaml:  ${ml[i].slice(0, 600)}`);
    });
    assert.equal(mismatches.length, 0, `${mismatches.length} mismatches in ${envName}:\n${mismatches.slice(0, 15).join('\n')}`);
  }
  setupLoaders();
  for (const [envName, env] of Object.entries(LOADER_ENVS)) {
    const py = run(PYTHON, ['-I', '-c', DRIVER], LOADER_CASES, env);
    const ml = run(PROBE, [REPO], LOADER_CASES, env);
    LOADER_CASES.forEach((c, i) => assert.equal(ml[i], py[i], `${envName}: ${JSON.stringify(c)}`));
    if (envName === 'switch_link_up') {
      assert.ok(py.some(line => line.includes(path.join(T, 'deep', 'sw3', 'bin', 'mesh-board-mcp'))),
        'the switch behind the link is the one used');
    }
    counts[`loader:${envName}`] = LOADER_CASES.length;
  }
  // The JSON cases met both sides of the line: text Python reads that the decoder refuses, and malformed text.
  assert.ok((counts['jsonreads:ok:strict'] ?? 0) > 100 && (counts['jsonreads:error:error'] ?? 0) > 100
    && (counts['jsonreads:ok:ok'] ?? 0) > 100, JSON.stringify(counts));
  console.log(JSON.stringify({cases: all.length, environments: Object.keys(ENVS).length, counts}));
});
