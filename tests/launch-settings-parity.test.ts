// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// launchsettings.py and its OCaml port (ocaml/launch/launch_settings.ml) on the same generated cases, compared
// byte for byte: results, messages, revisions and the bytes and modes of the files they write. Both run in a
// scratch directory outside the repository, on a fictional home with directories, symbolic links (inside,
// outside, looping, dangling) and non-ASCII names. The OCaml side is the probe
// ocaml/launch/test/settings/launch_settings_probe.exe (built by `dune build`); the test is skipped without it.
//
// A case marked `strict` holds JSON that Python's json.loads accepts and the OCaml decoder refuses (a duplicated
// key, NaN, a lone surrogate, an integer beyond 63 bits, an overflowing float): the OCaml side must refuse it,
// as a file that is not JSON, and the two results are not compared.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const PROBE = process.env.MESH_LAUNCH_SETTINGS_PROBE
  || path.join(REPO, 'ocaml/_build/default/launch/test/settings/launch_settings_probe.exe');
const PYTHON = process.env.MESH_PYTHON || 'python3';
const skip = fs.existsSync(PROBE) ? false : `the OCaml probe is not built (${PROBE})`;

const DRIVER = `
import sys, json, hashlib
sys.path.insert(0, ${JSON.stringify(REPO)})
from pathlib import Path
import launchsettings as L

def unhex(h):
    return bytes.fromhex(h).decode("utf-8", "surrogateescape")

def env_of(case):
    return {} if case.get("env") is None else {L.ENV: case["env"]}

def settings(s, rev):
    return {"doctor": json.dumps(s.doctor(), separators=(",", ":")),
            "source": None if s.source is None else str(s.source), "revision": rev}

def options(o, rev):
    return {"options": [[k, list(t)] for k, t in o.items()], "revision": rev}

def run(case):
    op = case["op"]
    home = Path(case["home"]) if "home" in case else None
    if op == "parse":
        return settings(L.parse(json.loads(case["text"]), home=home), None)
    if op == "load":
        return settings(*L.load_with_revision(env_of(case), home=home))
    if op == "defaults":
        return L.defaults(home)
    if op == "validate":
        return settings(L.validate_update(json.loads(case["agents"]), json.loads(case["roots"]), home=home,
                                          deny=tuple(Path(d) for d in case["deny"])), None)
    if op == "write_update":
        applied = case.get("applied")
        if applied == "current":
            try:
                applied = L.revision_of(Path(case["env"]).read_bytes())
            except (OSError, TypeError):
                applied = L.revision_of(b"")
        elif applied is not None:
            applied = L.revision_of(applied.encode())
        expected = applied if case["expected"] == "applied" and applied is not None else case["expected"]
        s, rev = L.write_update(json.loads(case["agents"]), json.loads(case["roots"]), expected, applied,
                                env_of(case), home=home, deny=tuple(Path(d) for d in case["deny"]))
        return settings(s, rev)
    if op == "allows":
        s = L.load_from_env(env_of(case), home=home)
        return [s.allows_cwd(c) for c in case["cwds"]]
    if op == "plain_folder":
        return L.plain_folder(unhex(case["hex"]))
    if op == "add_recent":
        return L.add_recent_folders(Path(case["file"]), [unhex(f) for f in case["folders"]], newest=case["newest"])
    if op == "options_load":
        return options(*L.load_agent_options(Path(case["file"])))
    if op == "options_write":
        expected = case.get("expected")
        if expected == "current":
            try:
                expected = L.load_agent_options(Path(case["file"]))[1]
            except L.InvalidLaunchSettings:
                expected = None
        o, rev = L.write_agent_options(Path(case["file"]), {k: tuple(t) for k, t in case["changes"]}, expected)
        return options(o, rev)
    if op == "revision":
        return L.revision_of(bytes.fromhex(case["hex"]))
    if op == "repr":
        return repr(unhex(case["hex"]))
    if op == "str":
        return str(json.loads(case["text"]))
    if op == "hidden_all":
        return [c for c in range(0x110000)
                if not 0xD800 <= c <= 0xDFFF and not L.plain_folder("/" + chr(c))]
    raise SystemExit("unknown op " + op)

for line in sys.stdin:
    case = json.loads(line)
    try:
        out = {"ok": run(case)}
    except L.OtherRunnerVersion as exc:
        out = {"error": {"type": "other_version", "message": str(exc)}}
    except L.InvalidLaunchSettings as exc:
        out = {"error": {"type": "invalid", "message": str(exc)}}
    except L.ConflictError as exc:
        out = {"error": {"type": "conflict:" + exc.code, "message": str(exc)}}
    except OSError:
        out = {"error": {"type": "os"}}
    except ValueError as exc:
        out = {"error": {"type": "value", "message": str(exc)}}
    print(json.dumps(out, sort_keys=True, separators=(",", ":"), ensure_ascii=True), flush=False)
`;

// mulberry32: the same cases on every run.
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
const random = rng(0x5eed1);
const int = (n: number): number => Math.floor(random() * n);
const pick = <T>(items: readonly T[]): T => items[int(items.length)];
const some = <T>(items: readonly T[], max: number): T[] => Array.from({length: int(max + 1)}, () => pick(items));
const hex = (text: string | Buffer): string => Buffer.from(text).toString('hex');

interface FileSpec { path: string; hex?: string; mode?: number; link?: string }
interface Case { op: string; strict?: boolean; setup?: FileSpec[]; report?: string[]; [key: string]: unknown }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-settings-parity-'));
after(() => fs.rmSync(temp, {recursive: true, force: true}));
const T = fs.realpathSync(temp);
const H = path.join(T, 'home');
const CWD = path.join(T, 'cwd');

function tree(): void {
  for (const dir of ['home/a/b', 'home/é dir', 'home/sp ace', 'home/secret/inner', 'home/x​y', 'outside', 'cwd/relative/x',
    'cases', 'fakehome']) fs.mkdirSync(path.join(T, dir), {recursive: true});
  fs.writeFileSync(path.join(H, 'file.txt'), 'x');
  const links: [string, string][] = [['alias', 'a'], ['out', path.join(T, 'outside')], ['loop', 'loop'], ['dangling', 'missing'],
    ['abs-in', path.join(H, 'a/b')], ['chain', 'alias/b'], ['secret-link', 'secret'], ['up', '..'], ['a/back', '../é dir']];
  for (const [name, target] of links) fs.symlinkSync(target, path.join(H, name));
  fs.symlinkSync(H, path.join(T, 'home-link'));
}
tree();

const ROOTS: unknown[] = [H, `${H}/a`, `${H}/a/b`, `${H}/a/`, `${H}//a`, `${H}/./a`, `${H}/a/../a`, `${H}/alias`, `${H}/alias/b`,
  `${H}/out`, `${H}/loop`, `${H}/dangling`, `${H}/file.txt`, `${H}/file.txt/..`, `${H}/missing`, `${H}/é dir`, `${H}/sp ace`,
  `${H}/secret`, `${H}/secret/inner`, `${H}/secret-link`, `${H}/x​y`, `${H}/abs-in`, `${H}/chain`, `${H}/up`, `${H}/a/back`,
  `${T}/home-link/a`, `${T}/outside`, '/', 'a', '', 'relative/x', `${H}/a\u0000`, `${H}/a\nb`,
  `${H}/${'é'.repeat(1023 - H.length)}`, `${H}/${'é'.repeat(1024 - H.length)}`, `${H}/${'a'.repeat(1024 - H.length)}`,
  1, null, true, ['x'], {a: 1}];
const AGENTS: unknown[] = ['claude', 'codex', 'codex-yolo', 'opencode', 'agy', 'copilot', 'gemini', 'pi', 'vibe', 'Claude', '',
  'codex ', 'emacs', 1, 1.5, null, true, ['claude'], {k: 'v', n: [1, null]}, 'é'.repeat(45), 'x'.repeat(50), '​',
  "a'b", 'a"b\'c', '\u0085 ', '😀'.repeat(41)];
const GOOD_ROOTS = [H, `${H}/a`, `${H}/a/b`, `${H}/a/`, `${H}//a/b`, `${H}/alias/b`, `${H}/é dir`, `${H}/sp ace`, `${H}/secret`,
  `${H}/secret/inner`, `${H}/x\u200by`, `${T}/home-link/a`, `${H}/a/back`, `${H}/chain`];
const PRESET_NAMES = ['claude', 'codex', 'codex-yolo', 'opencode', 'agy', 'copilot', 'gemini', 'pi', 'vibe'];
// Mostly valid lists (distinct entries), so that the accepted path is exercised as much as the refusals.
function distinct<T>(items: readonly T[], max: number): T[] {
  const pool = [...items];
  return Array.from({length: Math.min(pool.length, 1 + int(max))}, () => pool.splice(int(pool.length), 1)[0]);
}
const rootsValue = (): unknown => (random() < 0.6 ? distinct(GOOD_ROOTS, 3) : int(10) ? some(ROOTS, 4) : pick(ROOTS));
const agentsValue = (): unknown => (random() < 0.6 ? distinct(PRESET_NAMES, 5) : int(10) ? some(AGENTS, 4) : pick(AGENTS));
const VS = ['1', '1.0', 'true', '2', '"1"', '0', 'null', '1e0', '10e-1', 'false', '1.5'];
const DENY = [[], [`${H}/secret`], [`${H}/secret-link`], [`${H}/a/b`], ['home/secret'], [`${H}/missing/deeper`], [`${H}/loop`]];

// A JSON text for a settings object: usually exact, sometimes a field missing or extra, sometimes a value Python
// accepts and the strict decoder does not (then the case is marked strict).
function settingsText(): {text: string; strict: boolean} {
  const fields: [string, string][] = [
    ['v', random() < 0.5 ? '1' : pick(VS)],
    ['workspace_roots', JSON.stringify(rootsValue())],
    ['enabled_agents', JSON.stringify(agentsValue())],
  ];
  if (!int(15)) fields.splice(int(3), 1);
  if (!int(15)) fields.push(['extra', '1']);
  let strict = false;
  if (!int(12)) { fields.push([fields[0]?.[0] ?? 'v', '1']); strict = true; }
  if (!int(25)) { fields.push(['nan', pick(['NaN', '-Infinity', '1e400', '123456789012345678901234567890'])]); strict = true; }
  if (!int(25)) { fields.push(['s', '"\\ud800"']); strict = true; }
  for (let i = fields.length - 1; i > 0; i--) { const j = int(i + 1); [fields[i], fields[j]] = [fields[j], fields[i]]; }
  return {text: `{${fields.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(pick([', ', ',']))}}`, strict};
}

const cases: Case[] = [];
let serial = 0;
const caseDir = (): string => { const dir = path.join(T, 'cases', String(serial++)); return dir; };
const home = (): string => (int(10) ? H : pick([`${T}/home-link`, `${H}/`, `${T}/nohome`]));

for (let i = 0; i < 1500; i++) {
  const {text, strict} = settingsText();
  cases.push({op: 'parse', text, home: home(), strict});
}
for (let i = 0; i < 1200; i++) {
  cases.push({op: 'validate', agents: JSON.stringify(agentsValue()), roots: JSON.stringify(rootsValue()), home: home(),
    deny: pick(DENY)});
}
for (let i = 0; i < 600; i++) {
  const dir = caseDir();
  const file = path.join(dir, 'launch.json');
  const {text, strict} = settingsText();
  const setup: FileSpec[] = [];
  const kind = random() < 0.4 ? 9 : int(12);
  let env: string | null = file;
  if (kind === 0) env = null;
  else if (kind === 1) env = '';
  else if (kind === 2) env = 'relative.json';
  else if (kind === 3) { setup.push({path: file, hex: hex(text)}, {path: `${file}.link`, link: file}); env = `${file}.link`; }
  else if (kind === 4) { /* no file */ }
  else if (kind === 5) setup.push({path: file, hex: hex('\xff' + text)});
  else if (kind === 6) setup.push({path: file, hex: hex(' '.repeat(16384 - text.length + int(3)) + text)});
  else if (kind === 7) setup.push({path: file, hex: hex(`${text}/`)});
  else setup.push({path: file, hex: hex(text), mode: pick([0o600, 0o640, 0o644, 0o400])});
  if (kind === 8 && env) env = `${env}/`;
  cases.push({op: pick(['load', 'load', 'allows']), env, home: home(), setup, strict: strict && kind >= 3 && kind !== 4,
    cwds: some([...ROOTS.filter(r => typeof r === 'string' && !r.includes('\u0000')), `${H}/a/b/none`], 6)});
}
const VALID = (roots: string[], agents: string[]): string =>
  JSON.stringify({v: 1, workspace_roots: roots, enabled_agents: agents});
for (let i = 0; i < 700; i++) {
  const dir = caseDir();
  const file = path.join(dir, 'launch.json');
  const initial = int(6) ? VALID([`${H}/a`], ['claude']) : settingsText().text;
  const setup: FileSpec[] = [{path: file, hex: hex(initial), mode: pick([0o600, 0o640, 0o604, 0o664])}];
  const envKind = int(15);
  const env = envKind === 0 ? null : envKind === 1 ? `${dir}/none.json` : file;
  cases.push({op: 'write_update', env, home: home(), deny: pick(DENY), setup, report: [file],
    agents: JSON.stringify(agentsValue()), roots: JSON.stringify(rootsValue()),
    applied: pick(['current', 'current', 'current', 'current', 'current', 'other', null]),
    expected: pick(['applied', 'applied', 'applied', 'applied', 'applied', 'stale'])});
}

const FOLDER_PARTS = ['/', 'a', 'b', '..', '.', '/', 'é', '\u0085', '​', '⃁', '͸', ' ', '　', ' ', '"', '\\',
  '\u0000', '\n', '😀', '', 'z'];
function folder(): Buffer {
  const kind = int(20);
  if (kind === 0) return Buffer.from([0x2f, 0x61, 0xed, 0xa0, 0x80]);               // a lone surrogate, as UTF-8
  if (kind === 1) return Buffer.from([0x2f, 0xff]);                                // not UTF-8
  if (kind === 2) return Buffer.from(`/${'a'.repeat(1020 + int(6))}${pick(['', '"', '\\', 'é'])}`);
  if (kind === 3) return Buffer.from(`/${'\u0001'.repeat(170 + int(3))}`);
  return Buffer.from(`/${Array.from({length: int(6)}, () => pick(FOLDER_PARTS)).join('')}`);
}
for (let i = 0; i < 3000; i++) cases.push({op: 'plain_folder', hex: folder().toString('hex')});

const RUNNER_FILES = ['', '{}', '{"v": 1}', '{"v": 1.0, "recent_folders": ["/a", "/b", "/a", "rel", 3]}', '{"v": 2}', '{"v": "1"}',
  '{"v": true}', '[]', '"x"', 'not json', '{"v": 1, "v": 2}', '{"v": NaN}',
  '{"operator_name": "Ada", "recent_folders": "/a", "z": [1.5, 1e20, 0.0001, -0.0, 12345678901234567, "é\\u2028"], "v": 1}',
  '{"recent_folders": ["/1", "/2", "/3", "/4", "/5", "/6", "/7", "/8", "/9"], "k": {"n": null, "t": true}}',
  `{"pad": "${'x'.repeat(16330)}"}`, `{"pad": "${'x'.repeat(16400)}"}`];
for (let i = 0; i < 700; i++) {
  const dir = caseDir();
  const file = path.join(dir, 'settings.json');
  const content = pick(RUNNER_FILES);
  const setup: FileSpec[] = content === '' ? [] : [{path: file, hex: hex(content), mode: pick([0o600, 0o644])}];
  if (!int(20)) setup.push({path: `${file}.d`, hex: ''});
  cases.push({op: 'add_recent', file: int(20) ? file : dir, folders: Array.from({length: int(10)}, () => folder().toString('hex')),
    newest: random() < 0.5, setup, report: [file], strict: content.includes('"v": 1, "v"') || content.includes('NaN')});
}

const PRESETS = PRESET_NAMES;
const TOKENS = ['--model', 'x', '-c', 'a=b', 'é', '😀', '\u007f', 'x'.repeat(512), 'é'.repeat(512), 'é'.repeat(513), '', 'a\nb', 'a\rb',
  'a\u0000b', ' '];
function optionsText(): {text: string; strict: boolean} {
  const kind = int(14);
  if (kind === 0) return {text: 'nope', strict: false};
  if (kind === 1) return {text: '{"v": 1, "options": {"pi": ["a"], "pi": ["b"]}}', strict: true};
  if (kind === 2) return {text: '{"v": 1, "options": []}', strict: false};
  if (kind === 3) return {text: JSON.stringify({v: 1, options: Object.fromEntries([...PRESETS, 'emacs'].map(p => [p, ['x']]))}), strict: false};
  if (kind === 4) return {text: JSON.stringify({v: pick([2, '1', true, 1.0]), options: {}}), strict: false};
  if (kind === 5) return {text: JSON.stringify({v: 1, options: {[pick(['emacs', "it's", '​', ''])]: ['x']}}), strict: false};
  const options = Object.fromEntries(some(PRESETS, 4).map(p => [p, int(12) ? some(TOKENS, 4) : pick([[], 'x', [1], Array(33).fill('x')])]));
  return {text: JSON.stringify({v: 1, options, ...(int(15) ? {} : {extra: 1})}), strict: false};
}
for (let i = 0; i < 900; i++) {
  const dir = caseDir();
  const file = path.join(dir, 'agent-launch-options.json');
  const {text, strict} = optionsText();
  const exists = int(6) > 0;
  const setup: FileSpec[] = exists ? [{path: file, hex: hex(int(20) ? text : 'x'.repeat(16385)), mode: pick([0o600, 0o640, 0o644])}] : [];
  const write = random() < 0.6;
  const changes = some(PRESETS, 3).map(p => [p, int(4) ? some(TOKENS.slice(0, 7), 3) : []]);
  cases.push(write
    ? {op: 'options_write', file, changes, expected: pick(['current', 'current', 'stale', null]), setup, report: [file], strict: strict && exists}
    : {op: 'options_load', file, setup, strict: strict && exists});
}

for (let i = 0; i < 300; i++) cases.push({op: 'revision', hex: Buffer.from(Array.from({length: int(64)}, () => int(256))).toString('hex')});
for (let i = 0; i < 600; i++) {
  const chars = ["'", '"', '\\', '\t', '\n', '\r', '\u0000', '\u007f', '\u0085', ' ', 'é', '​', '⃁', '͸', '😀',
    '\u{e0001}', '\u{10ffff}', '', ' ', 'a', '　', ' ', '́'];
  cases.push({op: 'repr', hex: hex(Array.from({length: int(8)}, () => pick(chars)).join(''))});
}
for (let i = 0; i < 300; i++) cases.push({op: 'str', text: JSON.stringify(pick(AGENTS))});
cases.push({op: 'defaults', home: H}, {op: 'defaults', home: `${T}/home-link`}, {op: 'defaults', home: `${T}/nohome`},
  {op: 'hidden_all'});

function setup(): void {
  fs.rmSync(path.join(T, 'cases'), {recursive: true, force: true});
  for (const c of cases) {
    for (const f of c.setup ?? []) {
      fs.mkdirSync(path.dirname(f.path), {recursive: true});
      if (f.link !== undefined) fs.symlinkSync(f.link, f.path);
      else { fs.writeFileSync(f.path, Buffer.from(f.hex ?? '', 'hex')); fs.chmodSync(f.path, f.mode ?? 0o600); }
    }
  }
}

function state(): string[] {
  return cases.map(c => JSON.stringify((c.report ?? []).map(p => {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return null; }
    if (st.isSymbolicLink()) return {link: fs.readlinkSync(p)};
    if (!st.isFile()) return {kind: 'other'};
    return {hex: fs.readFileSync(p).toString('hex'), mode: st.mode & 0o777};
  })));
}

function run(command: string, args: string[]): {out: string[]; files: string[]} {
  setup();
  const result = spawnSync(command, args, {cwd: CWD, input: cases.map(c => JSON.stringify(c)).join('\n') + '\n',
    encoding: 'utf8', maxBuffer: 1 << 28, env: {PATH: process.env.PATH, HOME: path.join(T, 'fakehome'), LANG: 'C.UTF-8'}});
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.split('\n');
  out.pop();
  assert.equal(out.length, cases.length, 'one result per case');
  return {out, files: state()};
}

test('launchsettings.py and its OCaml port agree on every generated case', {skip}, t => {
  const python = run(PYTHON, ['-I', '-c', DRIVER]);
  const ocaml = run(PROBE, []);
  let compared = 0;
  let strict = 0;
  const notJson = /is not JSON$|: not valid JSON$/;
  for (const [i, c] of cases.entries()) {
    const where = `case ${i}: ${JSON.stringify(c).slice(0, 400)}`;
    if (c.strict) {
      strict++;
      const refused = ocaml.out[i] === '{"strict_refused":true}'
        || notJson.test((JSON.parse(ocaml.out[i]) as {error?: {message?: string}}).error?.message ?? '');
      assert.ok(refused || ocaml.out[i] === python.out[i], `${where}\nOCaml did not refuse: ${ocaml.out[i]}`);
      continue;
    }
    assert.equal(ocaml.out[i], python.out[i], where);
    assert.equal(ocaml.files[i], python.files[i], `${where} (files)`);
    compared++;
  }
  const summary = [...new Set(cases.map(c => c.op))].map(op => {
    const rows = cases.flatMap((c, i) => (c.op === op && !c.strict ? [python.out[i]] : []));
    return `${op}: ${rows.length} (${rows.filter(r => r.startsWith('{"error"')).length} refused)`;
  });
  t.diagnostic(`${compared} compared, ${strict} strict; ${summary.join(', ')}`);
  assert.ok(compared > 9000 && strict > 50, `${compared} compared, ${strict} strict`);
  const hidden = JSON.parse(python.out[cases.length - 1]).ok as number[];
  assert.ok(hidden.length > 800_000 && hidden.includes(0x20c1) && !hidden.includes(0xe9), 'the exhaustive category table ran');
  const ops = new Set(cases.map(c => c.op));
  for (const op of ops) {
    const outcomes = new Set(cases.flatMap((c, i) => (c.op === op && !c.strict ? [python.out[i].startsWith('{"ok":') ? 'ok' : python.out[i].startsWith('{"error":') ? 'error' : 'other'] : [])));
    if (!['plain_folder', 'revision', 'repr', 'str', 'defaults', 'hidden_all'].includes(op))
      assert.ok(outcomes.has('ok') && outcomes.has('error'), `${op} has both outcomes: ${[...outcomes]}`);
  }
});
