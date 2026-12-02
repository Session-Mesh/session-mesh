// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml library `mesh_lifecycle` (ocaml/lifecycle): the scenarios below are generated from
// fixed seeds, run through the real Python modules (respawn.py, organize.py, management.py, accountswitch.py) with
// `python3 -I` from a scratch directory, and compared with the vectors committed in ocaml/lifecycle/test/vectors, which
// `dune runtest ocaml/lifecycle` replays through the OCaml code. Regenerate the committed files with
// MESH_WRITE_VECTORS=1.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'lifecycle', 'test', 'vectors');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';

/** Run a probe script with the repository's modules importable, from a fresh scratch directory. */
function python(script: string, input: unknown, base: string = os.tmpdir()): any {
  const scratch = fs.mkdtempSync(path.join(base, 'lifecycle-'));
  try {
    const output = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
SCRATCH = ${JSON.stringify(scratch)}
INPUT = json.load(sys.stdin)
${script}`], {
      cwd: scratch, input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 1 << 28,
      env: {PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, MESH_CONF_DIR: path.join(scratch, 'conf'),
        MESH_CACHE_DIR: path.join(scratch, 'cache')},
    });
    // The scratch directory reads as /scratch, so that the vectors do not depend on it. Replaced in the decoded
    // strings: json.dumps escapes a non-ASCII path, which the raw output would not show literally.
    return scratchless(JSON.parse(output.trim().split('\n').at(-1)!), scratch);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

function scratchless(value: unknown, scratch: string): any {
  if (typeof value === 'string') return value.replaceAll(scratch, '/scratch');
  if (Array.isArray(value)) return value.map(v => scratchless(v, scratch));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [scratchless(k, scratch), scratchless(v, scratch)]));
  }
  return value;
}

describe('probe harness', () => {
  test('a scratch path with non-ASCII characters reads as /scratch', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-é-'));
    try {
      assert.deepStrictEqual(python('print(json.dumps({SCRATCH: [SCRATCH + "/conf"]}))', null, base),
        {'/scratch': ['/scratch/conf']});
    } finally {
      fs.rmSync(base, {recursive: true, force: true});
    }
  });
});

// ------------------------------------------------------------------- Python number semantics

// Carried as JSON text: a JavaScript number cannot hold the integers above 2^53 this is about.
const NUMBER_TEXTS = ['0', '-0.0', '1', '1.0', 'true', 'false', '2', '-1.5', '1.5', '-2', '9007199254740992',
  '9007199254740993', '9007199254740992.0', '9007199254740994.0', '4611686018427387903', '4611686018427387904',
  '4611686018427387904.0', '-4611686018427387904', '-4611686018427387905', '-4611686018427387904.0',
  '9223372036854775807', '18446744073709551616', '18446744073709551616.0', '1e23', '100000000000000000000000',
  '99999999999999991611392', '1e308', `1${'0'.repeat(400)}`, `-1${'0'.repeat(400)}`, 'NaN', 'Infinity',
  '-Infinity', '"1"', 'null'];

describe('python numbers', () => {
  test('==, <, >, respawn._number and organize._number match Python', () => {
    const out = python(`
import respawn, organize
v = [json.loads(t) for t in INPUT]
print(json.dumps({"eq": [[a == b for b in v] for a in v],
                  "lt": [[isinstance(a, (int, float)) and isinstance(b, (int, float)) and a < b for b in v] for a in v],
                  "number": [respawn._number(a) for a in v], "plain": [organize._number(a) for a in v]}))`,
    NUMBER_TEXTS);
    check('numbers.json', {texts: NUMBER_TEXTS, ...out});
  });
});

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

function check(name: string, vector: unknown) {
  const file = path.join(DIR, name);
  if (WRITE) {
    fs.mkdirSync(DIR, {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(vector)}\n`);
    return;
  }
  assert.deepStrictEqual(JSON.parse(JSON.stringify(vector)), JSON.parse(fs.readFileSync(file, 'utf8')));
}

// ------------------------------------------------------------------- organize.clean

const CHARS = ['a', 'Z', '0', ' ', '  ', '\t', '\n', '\r', '\x00', '\x1f', '\x7f', '\x85', '\x9b', '\xa0', ' ',
  '‪', '‮', '⁦', '⁩', '　', ' ', 'é', '日', '😀', '-', 'word ', '​'];

describe('organize.clean', () => {
  test('matches Python on random text', () => {
    const r = rng(1);
    const texts: string[] = ['', ' ', 'x'.repeat(70), ' a  b ', 'é'.repeat(61)];
    for (let i = 0; i < 400; i++) {
      let s = '';
      const n = r.int(30) + (r.chance(0.1) ? 60 : 0);
      for (let j = 0; j < n; j++) s += r.pick(CHARS);
      texts.push(s);
    }
    const out = python('import organize\nprint(json.dumps([organize.clean(t) for t in INPUT]))', texts);
    check('clean.json', texts.map((text, i) => ({text, out: out[i]})));
  });
});

// ------------------------------------------------------------------- respawn: entries and expectations

const NAMES = ['a', 'b', 'ok-1', 'c_2', 'bad name', '', 'x'.repeat(49), 5, null];
const SIDS = ['11111111-2222-3333-4444-555555555555', 'ses_abcdefgh1', 'short', '-dashstart1', null, 12,
  'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'];
const KINDS = ['claude', 'codex', 'pi', 'opencode', 'gemini', 'agy', 'copilot', 'vibe', 'shell', 'other', null];
const HEX64 = 'a'.repeat(64);

function rawAgent(r: ReturnType<typeof rng>) {
  const a: Record<string, unknown> = {type: r.pick(KINDS), argv: r.pick([[], ['--resume', 'x'], ['a', 5], 'x', null])};
  if (r.chance(0.9)) a.session_id = r.pick(SIDS);
  if (r.chance(0.5)) a.identity_source = r.pick(['hooks', 'argv', 'other', null, 'claude_hooks']);
  if (r.chance(0.5)) a.started = r.pick([0, -1, 5, 1000.5, null, 'x', true]);
  return a;
}

function rawEntry(r: ReturnType<typeof rng>) {
  const e: Record<string, unknown> = {
    name: r.pick(NAMES), cwd: r.pick(['/tmp/a', 'rel/x', '/a\u0000b', null, '/']),
    created: r.pick([1, 1.5, 0, -3, true, null, '1', 100]),
    agent: r.chance(0.3) ? null : r.chance(0.1) ? 'agent' : rawAgent(r),
    cmd: r.pick([null, 'vim x', '  \t ', 5, 'bash']),
    lost_at: r.pick([null, 10, 'x', 2.5]),
  };
  if (r.chance(0.7)) e.org = r.pick([null, 'x', {label: r.pick(['L', ' ', 5, null, '‪ x']), folder: r.pick(['F', '', null]),
    rank: r.pick([0, 3, -1, true, 1.5, null])}]);
  if (r.chance(0.4)) e.account = r.pick(['work', 'Bad', '', null, 'a'.repeat(33)]);
  if (r.chance(0.3)) e.account_context_revision = r.pick([HEX64, 'abc', null]);
  if (r.chance(0.2)) e.default_context_revision = r.pick([HEX64, 'abc', null, 5]);
  if (r.chance(0.2)) e.restoring = r.pick([{nonce: 'f'.repeat(32)}, {nonce: 'f'.repeat(32), created: 7}, {nonce: 'x'}, null, 'n']);
  return e;
}

function rawSession(r: ReturnType<typeof rng>, names = ['a', 'b', 'c'], created = [1, 2, 3]) {
  const s: Record<string, unknown> = {name: r.pick(names), created: r.pick(created), cwd: r.pick(['/tmp/a', '/gone/x', '/tmp/b'])};
  if (r.chance(0.6)) {
    const agent: Record<string, unknown> = {type: r.pick(['claude', 'codex', 'opencode', 'copilot', 'gemini', 'vibe', 'pi'])};
    if (r.chance(0.8)) agent.session_id = r.pick(['11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      'ses_abcdefgh1', 'ses_zzzzzzzz9', null]);
    if (r.chance(0.7)) agent.identity_source = r.pick(['open_rollout', 'pid_metadata', 'copilot_hooks', 'opencode_hook',
      'argv_resume', 'history_cwd', null]);
    if (r.chance(0.5)) agent.started = r.pick([500, 501.5, 900, null]);
    if (r.chance(0.6)) agent.argv = r.pick([[], ['--resume', 'x']]);
    s.agent = agent;
  } else if (r.chance(0.7)) {
    s.cmd = r.pick(['bash', '-zsh', '/usr/bin/fish -l', 'vim notes', null, 'make  test']);
  }
  if (r.chance(0.3)) s.label = r.pick(['L1', '', null]);
  if (r.chance(0.3)) s.folder = r.pick(['F', null]);
  if (r.chance(0.3)) s.rank = r.pick([0, 1, 2, null]);
  if (r.chance(0.2)) s.account = r.pick(['work', 'home']);
  if (r.chance(0.1)) s.account_context_revision = HEX64;
  if (r.chance(0.1)) s.default_context_revision = HEX64;
  return s;
}

const ENTRY_PROBE = `
import respawn
def attempt(f):
    try:
        return {"ok": f()}
    except ValueError as e:
        return {"error": str(e)}
res = {"valid": [respawn.valid_entry(e) for e in INPUT["entries"]],
       "entry_of": [respawn.entry_of(s) for s in INPUT["sessions"]],
       "expected": [attempt(lambda x=x: respawn.parse_expected(x)) for x in INPUT["expected"]],
       "mismatch": []}
offers = [e for e in (respawn.valid_entry(e) for e in INPUT["offers"]) if e]
for x in res["expected"]:
    if "ok" in x:
        res["mismatch"].append([respawn.offer_mismatch(o, x["ok"]) for o in offers])
print(json.dumps(res))
`;

describe('respawn entries', () => {
  test('valid_entry, entry_of, parse_expected and offer_mismatch match Python', () => {
    const r = rng(2);
    const entries = Array.from({length: 400}, () => rawEntry(r));
    const sessions = Array.from({length: 300}, () => rawSession(r));
    const offers = [
      {name: 'a', cwd: '/tmp/a', created: 1, agent: {type: 'claude', session_id: SIDS[0], argv: []}, cmd: null, lost_at: 5},
      {name: 'b', cwd: '/tmp/b', created: 2.5, agent: null, cmd: null, lost_at: 5},
    ];
    const expected: unknown[] = [null, [], {}];
    for (let i = 0; i < 300; i++) {
      const x: Record<string, unknown> = {name: r.pick(['a', 'b', 'bad name', 5]), created: r.pick([1, 2.5, 2, 'x', true]),
        agent_kind: r.pick(KINDS), resume_id: r.pick([null, SIDS[0], 'short', SIDS[6]]),
        cwd: r.pick(['/tmp/a', '/tmp/b', 'rel', '', '/' + 'x'.repeat(4096)])};
      if (r.chance(0.05)) delete x.cwd;
      if (r.chance(0.05)) x.extra = 1;
      expected.push(x);
    }
    const input = {entries, sessions, expected, offers};
    check('respawn-entries.json', {input, output: python(ENTRY_PROBE, input)});
  });
});

// ------------------------------------------------------------------- respawn: recording listings

const RECORD_PROBE = `
import respawn, time
respawn.FILE = __import__("pathlib").Path(SCRATCH) / "conf" / "sessions-snapshot.json"
respawn.time.monotonic = lambda: 0.0
respawn.usable = lambda e: not e["cwd"].startswith("/gone")
real_write = respawn.fsutil.atomic_write
def failing(*a, **k):
    raise OSError("refused")
out = []
for case in INPUT:
    for p in (respawn.FILE, respawn.identity_file()):
        if p.exists():
            p.unlink()
    if case.get("initial") is not None:
        respawn.FILE.parent.mkdir(parents=True, exist_ok=True)
        respawn.FILE.write_text(json.dumps(case["initial"]))
    steps = []
    for step in case["steps"]:
        seen = None if step.get("seen") is None else {tuple(k) for k in step["seen"]}
        nonces = {tuple(k): v for k, v in step.get("nonces", [])}
        respawn.fsutil.atomic_write = failing if step.get("fail") else real_write
        respawn.time.time = lambda now=step["now"]: now     # the first-run migration reads the clock
        offers, durable = respawn.record(step["mesh"], not step.get("unlisted"), step["now"], step.get("host"), nonces, seen, 0.0)
        respawn.fsutil.atomic_write = real_write
        reg = respawn.identity_file()
        steps.append({
            "restorable": offers, "durable": durable,
            "file": respawn.FILE.read_text() if respawn.FILE.exists() else None,
            "registry": reg.read_text() if reg.exists() else None,
            "management_lost": respawn.management_lost(step["now"]),
            "provisional": [[k[0], k[1], v] for k, v in respawn.provisional().items()],
            "mail_offers": respawn.mail_offers(step["now"]),
            "by_rank": respawn.by_rank(["a", "b", "c", "z"]),
            "legacy": respawn.legacy_rebind_offers(),
            "lost_entry": respawn.lost_entry("a"),
        })
    out.append(steps)
print(json.dumps(out))
`;

describe('respawn record', () => {
  test('listing sequences match Python', () => {
    const r = rng(3);
    const cases = [];
    for (let c = 0; c < 80; c++) {
      let now = r.pick([1000, 5000.5]);
      const steps = [];
      const length = 2 + r.int(8);
      for (let i = 0; i < length; i++) {
        now += r.pick([1, 10, 100, 86400, 14 * 86400 + 1, 13 * 86400 + 100, 30]);
        const mesh = r.chance(0.15) ? [] : Array.from({length: r.int(4)}, () => rawSession(r));
        const step: Record<string, unknown> = {mesh, now, host: r.pick(['1:100', '1:100', '2:200', null, 'bad'])};
        if (r.chance(0.1)) step.fail = true;
        if (r.chance(0.05)) step.unlisted = true;
        if (r.chance(0.2)) step.seen = [...mesh.map((s: any) => [s.name, s.created]), ...(r.chance(0.5) ? [['b', 2]] : [])];
        if (r.chance(0.3)) step.nonces = mesh.filter(() => r.chance(0.5)).map((s: any) => [[s.name, s.created], r.pick(['0'.repeat(32), 'e'.repeat(32)])]);
        steps.push(step);
      }
      const initial = r.chance(0.2) ? r.pick([{version: 1, host: '1:100', live: [rawEntry(r), rawEntry(r)], lost: [rawEntry(r)]}, 'not json', [1]]) : null;
      cases.push({initial, steps});
    }
    // The caps: more sessions than the snapshot keeps offers for, lost at once by a host restart.
    for (const count of [199, 200, 205]) {
      const live = Array.from({length: count}, (_, i) => ({...lostEntry(`s${i}`, 1 + (i % 7)), lost_at: null}));
      cases.push({initial: {version: 1, host: '1:100', live, lost: []},
        steps: [{mesh: [], now: 5000, host: '2:200'}, {mesh: [], now: 5000 + 13 * 86400, host: '2:200'}]});
    }
    // One hooked agent seen again and again: which conversation the snapshot keeps (_keep_hooked_conversation).
    for (let c = 0; c < 80; c++) {
      let now = 1000;
      const type = r.pick(['opencode', 'copilot', 'gemini', 'claude']);
      const steps = [];
      for (let i = 0; i < 2 + r.int(5); i++) {
        now += 10;
        const agent: Record<string, unknown> = {type, argv: [],
          session_id: r.pick(['ses_abcdefgh1', 'ses_zzzzzzzz9', '11111111-2222-3333-4444-555555555555', null]),
          identity_source: r.pick(['opencode_hook', 'copilot_hooks', 'argv_resume', 'open_rollout', null])};
        const started = r.pick([null, 500, 501, 900]);
        if (started !== null) agent.started = started;
        steps.push({mesh: [{name: 'a', created: 1, cwd: '/tmp/a', agent}], now, host: '1:100'});
      }
      cases.push({initial: null, steps});
    }
    check('respawn-record.json', {input: cases, output: python(RECORD_PROBE, cases)});
  });
});

// ------------------------------------------------------------------- respawn: offers and restore intent

const RESTORE_PROBE = `
import respawn
respawn.FILE = __import__("pathlib").Path(SCRATCH) / "conf" / "sessions-snapshot.json"
respawn.usable = lambda e: not e["cwd"].startswith("/gone")
real_write = respawn.fsutil.atomic_write
def failing(*a, **k):
    raise OSError("refused")
respawn.time.time = lambda: 5000.0     # the registry migration reads the clock
out = []
for case in INPUT:
    respawn.FILE.parent.mkdir(parents=True, exist_ok=True)
    respawn.FILE.write_text(json.dumps(case["initial"]))
    if respawn.identity_file().exists():
        respawn.identity_file().unlink()
    if case.get("registry") is not None:
        respawn.identity_file().write_text(json.dumps(case["registry"]))
        os.chmod(respawn.identity_file(), 0o600)
    results = []
    for op in case["ops"]:
        respawn.fsutil.atomic_write = failing if op.get("fail") else real_write
        try:
            kind = op["op"]
            if kind == "begin":
                respawn.begin_restoring(op["name"], op["created"], op["nonce"])
            elif kind == "bind":
                respawn.bind_restoring(op["name"], op["created"], op["nonce"], op["session_created"])
            elif kind == "clear":
                respawn.clear_restoring(op["name"], op["created"])
            elif kind == "drop":
                respawn.drop_lost(op["names"], required=op["required"])
            elif kind == "forget":
                respawn.forget_live(op["name"], op.get("created"))
            elif kind == "rename":
                respawn.rename_folder(op["old"], op["new"])
            elif kind == "rebind":
                original = respawn.lost_entry(op["expected"]["name"])
                respawn.rebind_offer(respawn.parse_expected(op["expected"]), original, op["account"], op["revision"])
            res = "ok"
        except LookupError:
            res = "lookup"
        except OSError:
            res = "oserror"
        respawn.fsutil.atomic_write = real_write
        results.append({"result": res, "file": respawn.FILE.read_text(), "legacy": respawn.legacy_rebind_offers()})
    out.append(results)
print(json.dumps(out))
`;

function lostEntry(name: string, created: number, extra: Record<string, unknown> = {}) {
  return {name, cwd: '/tmp/' + name, created, agent: {type: 'claude', session_id: SIDS[0], argv: []}, cmd: null, lost_at: 10,
    org: {label: null, folder: 'F', rank: null}, ...extra};
}

describe('respawn restore', () => {
  test('intent, drop, forget, folder rename and rebind match Python', () => {
    const r = rng(4);
    const cases = [];
    for (let c = 0; c < 200; c++) {
      const lost = [lostEntry('a', 1, {account: 'work'}), lostEntry('b', 2), lostEntry('c', 3, {account: 'home'})];
      const live = [lostEntry('a', 1), lostEntry('d', 4)].map((e) => ({...e, lost_at: null}));
      const phase: Record<string, string> = {a: 'none', b: 'none', c: 'none'};
      const present: Record<string, boolean> = {a: true, b: true, c: true};
      const ops = [];
      for (let i = 0; i < 2 + r.int(8); i++) {
        const name = r.pick(['a', 'b', 'c']);
        const created = ({a: 1, b: 2, c: 3} as any)[name];
        const nonce = r.pick(['0'.repeat(32), 'e'.repeat(32)]);
        const kind = r.pick(['begin', 'bind', 'clear', 'drop', 'forget', 'rename', 'rebind']);
        const fail = r.chance(0.15);
        const ok = !fail;
        if (kind === 'begin' && phase[name] === 'none') {
          ops.push({op: 'begin', name, created, nonce, fail});
          if (present[name] && ok) phase[name] = 'intent';
        } else if (kind === 'bind' && phase[name] === 'intent') {
          ops.push({op: 'bind', name, created, nonce: 'n/a', session_created: r.pick([7, 8.5]), fail});
          if (present[name] && ok) phase[name] = 'bound';
        } else if (kind === 'clear' && phase[name] === 'intent') {
          ops.push({op: 'clear', name, created, fail});
          if (present[name] && ok) phase[name] = 'none';
        } else if (kind === 'drop') {
          const names = r.pick([[name], [name, 'zz'], []]);
          const required = r.chance(0.5);
          ops.push({op: 'drop', names, required, fail});
          if (ok && (!required || names.every((n: string) => present[n]))) for (const n of names) present[n] = false;
        } else if (kind === 'forget') {
          ops.push({op: 'forget', name: r.pick(['a', 'd', 'q']), created: r.pick([1, 4, 9, null]), fail});
        } else if (kind === 'rename') {
          ops.push({op: 'rename', old: r.pick(['F', 'G', ' F ', '']), new: r.pick(['G', 'F', '', 'H']), fail});
        } else if (kind === 'rebind') {
          ops.push({op: 'rebind', expected: {name, created, agent_kind: 'claude', resume_id: r.chance(0.8) ? SIDS[0] : null,
            cwd: '/tmp/' + name}, account: 'work', revision: HEX64, fail});
        }
      }
      cases.push({initial: {version: 1, host: null, live, lost}, ops});
    }
    // The bind op carries the nonce of the marker it binds: filled in from the begin before it.
    for (const c of cases) {
      const nonces: Record<string, string> = {};
      for (const op of c.ops as any[]) {
        if (op.op === 'begin') nonces[op.name] = op.nonce;
        if (op.op === 'bind') op.nonce = nonces[op.name];
      }
    }
    // Saved Claude offers carry no conversation in the snapshot: the registry holds it (listed with the registry's id, and
    // only that id can be bound), a contested one and one without registry entry are not listed.
    const U = '11111111-2222-3333-4444-555555555555';
    const registryEntry = (name: string, created: number, id: string | null, generation: number) => ({
      session: {name, created, nonce: null}, agent: 'claude', id, source: 'observed', evidence: 'migrated:hooks',
      agent_started: null, observed_at: 5000, generation, state: id ? 'active' : 'contested', holds_open: false});
    const bare = (name: string, created: number, sid: string | null) =>
      lostEntry(name, created, {account: 'work', agent: {type: 'claude', session_id: sid, argv: []}});
    const claude = (name: string, created: number, id: string | null) => ({op: 'rebind', fail: false, account: 'work',
      revision: HEX64, expected: {name, created, agent_kind: 'claude', resume_id: id, cwd: '/tmp/' + name}});
    cases.push({
      initial: {version: 1, host: null, live: [],
        lost: [bare('a', 1, null), bare('b', 2, null), bare('c', 3, null), bare('d', 4, SIDS[1])]},
      registry: {version: 1, generation: 3, entries: [registryEntry('a', 1, U, 1), registryEntry('b', 2, null, 2),
        registryEntry('d', 4, U, 3)]},
      ops: [claude('c', 3, SIDS[0]), claude('b', 2, U), claude('a', 1, null), claude('a', 1, SIDS[0]), claude('d', 4, SIDS[1]),
        claude('d', 4, U), claude('a', 1, U)]});
    check('respawn-restore.json', {input: cases, output: python(RESTORE_PROBE, cases)});
  });
});

// ------------------------------------------------------------------- respawn: identity claims

const CLAIM_PROBE = `
import respawn
respawn.FILE = __import__("pathlib").Path(SCRATCH) / "conf" / "sessions-snapshot.json"
out = []
for case in INPUT:
    for p in (respawn.FILE, respawn.identity_file()):
        if p.exists():
            p.unlink()
    respawn.FILE.parent.mkdir(parents=True, exist_ok=True)
    respawn.FILE.write_text(json.dumps(case["snapshot"]))
    respawn._LAST_LISTED[0] = None
    steps = []
    for claim in case["claims"]:
        respawn.time.time = lambda now=claim["now"]: now
        state = respawn.claim_identity(claim["session"], claim["agent"], claim["id"], claim["source"], claim["evidence"],
                                       live=claim.get("live"), fill_only=claim.get("fill_only", False))
        reg = respawn.identity_file()
        steps.append({"state": state, "registry": reg.read_text() if reg.exists() else None,
                      "resolved": [respawn.resolved_identity(e, respawn.identities()) for e in respawn._load()["lost"]]})
    out.append(steps)
print(json.dumps(out))
`;

describe('respawn identity claims', () => {
  test('claim_identity and resolved_identity match Python', () => {
    const r = rng(5);
    const U = ['11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'];
    const inc = () => r.pick([{name: 'a', created: 1, nonce: null}, {name: 'b', created: 2, nonce: null},
      {name: 'a', created: null, nonce: '0'.repeat(32)}, {name: 'c', created: 3, nonce: 'e'.repeat(32)}, {name: 'bad name', created: 1, nonce: null}]);
    const cases = [];
    for (let c = 0; c < 150; c++) {
      const snapshot = {version: 1, host: null,
        live: [lostEntry('a', 1, {lost_at: null, agent: {type: 'claude', session_id: U[0], argv: [], identity_source: r.pick(['hooks', 'argv'])}})],
        lost: [lostEntry('b', 2, r.chance(0.3) ? {account: 'work', account_context_revision: HEX64} : {}),
          lostEntry('c', 3, {agent: {type: 'codex', session_id: U[1], argv: []}})]};
      let now = 100;
      const claims = [];
      for (let i = 0; i < 1 + r.int(10); i++) {
        now += r.pick([1, 5, 70]);
        const claim: Record<string, unknown> = {session: inc(), agent: r.pick(['claude', 'claude', 'codex', 'nobody']),
          id: r.pick([...U, ...U, 'not-an-id']), source: r.pick(['chosen', 'hook', 'observed', 'hook', 'other']),
          evidence: r.pick(['launch:new', 'hook:x', 'hook:y', 'bad evidence']), now};
        if (r.chance(0.5)) claim.live = r.pick([[], [{name: 'a', created: 1, nonce: null}], [{name: 'b', created: 2, nonce: null}, {name: 'c', created: 3, nonce: null}]]);
        if (r.chance(0.3)) claim.fill_only = true;
        claims.push(claim);
      }
      cases.push({snapshot, claims});
    }
    check('respawn-claims.json', {input: cases, output: python(CLAIM_PROBE, cases)});
  });
});

// ------------------------------------------------------------------- respawn: the window of an in-place restart

// stop_agent_if gives the session a new `created` and keeps its nonce. These vectors record what respawn.claim_identity
// answers for a launch of the same conversation in another session between that stop and the start that follows (a
// History resume): the OCaml restart carries the registry holder to the new `created` (Respawn_snapshot.Holder_carry),
// the deliberate divergence; test_lifecycle.ml checks that without the carry it answers as Python, and with it `held`
// to a launch of the carried conversation whose host list names the session at its new `created` (with or without the
// nonce, whether the entry knew its `created` or its nonce alone), Python's answer otherwise (a host list read before
// the stop included).
const WINDOW_PROBE = `
import respawn
respawn.FILE = __import__("pathlib").Path(SCRATCH) / "conf" / "sessions-snapshot.json"
out = []
for case in INPUT:
    for p in (respawn.FILE, respawn.identity_file()):
        if p.exists():
            p.unlink()
    respawn.FILE.parent.mkdir(parents=True, exist_ok=True)
    respawn.FILE.write_text(json.dumps({"version": 1, "host": None, "live": [], "lost": []}))
    respawn._LAST_LISTED[0] = None
    states = []
    for claim in case["before"] + [case["window"]]:
        respawn.time.time = lambda now=claim["now"]: now
        states.append(respawn.claim_identity(claim["session"], claim["agent"], claim["id"], claim["source"],
                                             claim["evidence"], live=claim.get("live")))
    reg = respawn.identity_file()
    out.append({"before": states[:-1], "window": states[-1], "registry": reg.read_text() if reg.exists() else None})
print(json.dumps(out))
`;

describe('respawn: a launch between the stop and the start of an in-place restart', () => {
  test('claim_identity in the window matches the recorded Python answers', () => {
    const U = '11111111-2222-3333-4444-555555555555';
    const V = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const N = 'a'.repeat(32);
    const M = 'b'.repeat(32);
    const before = {name: 'w', created: 100.5, nonce: N};
    const after = {name: 'w', created: 200.5, nonce: N};
    const cases = [];
    for (const held of [{name: 'w', created: 100.5, nonce: N}, {name: 'w', created: 100.5, nonce: null},
      {name: 'w', created: null, nonce: N}]) {
      for (const source of ['chosen', 'hook', 'observed']) {
        for (const [agent, id] of [['claude', U], ['claude', V], ['codex', U]]) {
          // the last two: a host list read before the stop
          for (const live of [[after], [{...after, nonce: null}], [after, {name: 'x', created: 300, nonce: M}], [before],
            [before, {name: 'x', created: 300, nonce: M}]]) {
            cases.push({
              stop: {session: before, created: after.created},
              before: [{session: held, agent: 'claude', id: U, source, evidence: 'launch:session_id', now: 500,
                live: [before]}],
              window: {session: {name: 'x', created: null, nonce: M}, agent, id, source: 'chosen',
                evidence: 'launch:history', now: 510, live},
            });
          }
        }
      }
    }
    check('respawn-holder-window.json', {input: cases, output: python(WINDOW_PROBE, cases)});
  });
});

// ------------------------------------------------------------------- organize

const ORGANIZE_PROBE = `
import organize, pathlib
organize.FILE = pathlib.Path(SCRATCH) / "conf" / "mesh.json"
events = []
organize.fsutil.conversation_optional = lambda op, **f: events.append({"op": op, **f})
out = []
for case in INPUT:
    folder = organize.FILE.parent
    folder.mkdir(parents=True, exist_ok=True)
    for p in folder.iterdir():
        p.unlink()
    if case.get("initial") is not None:
        organize.FILE.write_text(case["initial"])
    steps = []
    for step in case["steps"]:
        organize.time.time = lambda now=step["now"]: now
        del events[:]
        sessions = [{"name": n, "created": c} for n, c in step.get("sessions", [])]
        try:
            kind = step["kind"]
            if kind == "apply":
                result = organize.apply(step["body"], sessions)
            elif kind == "view":
                result = organize.view(sessions, prune=step["prune"], read_at=step.get("read_at"))
            elif kind == "carry":
                result = organize.carry(tuple(step["source"]), tuple(step["target"]), step["saved"])
            else:
                result = organize.arrangement(step["name"], step["created"])
            res = {"ok": result}
        except ValueError as e:
            res = {"error": str(e)}
        res["events"] = list(events)
        res["file"] = organize.FILE.read_text() if organize.FILE.exists() else None
        res["aside"] = len([p for p in folder.iterdir() if ".corrupt-" in p.name])
        steps.append(res)
    out.append(steps)
print(json.dumps(out))
`;

describe('organize', () => {
  test('operation sequences match Python', () => {
    const r = rng(6);
    const cases = [];
    for (let c = 0; c < 300; c++) {
      let now = 1000;
      const steps = [];
      let live: [string, number][] = [['a', 1], ['b', 2], ['c', 3]];
      for (let i = 0; i < 3 + r.int(10); i++) {
        now += r.pick([1, 10, 40]);
        if (r.chance(0.2)) live = live.map(([n, cr]) => [n, r.chance(0.3) ? cr + 10 : cr]).filter(() => r.chance(0.9)) as [string, number][];
        const kind = r.pick(['apply', 'apply', 'apply', 'apply', 'view', 'carry', 'arrangement']);
        const step: Record<string, unknown> = {kind, now, sessions: live};
        if (kind === 'apply') {
          const op = r.pick(['rename', 'move', 'folder-add', 'folder-rename', 'folder-remove', 'folder-move', 'nope', 7, null]);
          const body: Record<string, unknown> = {op};
          if (r.chance(0.8)) body.id = r.pick(['a', 'b', 'c', 'z', null, 3]);
          if (r.chance(0.6)) body.label = r.pick(['Mine', ' x\ty ', '', '‪E', null, 'L'.repeat(70)]);
          if (r.chance(0.6)) body.folder = r.pick(['F', 'G', '', ' F ', null]);
          if (r.chance(0.5)) body.name = r.pick(['F', 'G', 'H', '', ' G']);
          if (r.chance(0.4)) body.old = r.pick(['F', 'G', 'X']);
          if (r.chance(0.4)) body.new = r.pick(['G', 'F', 'K', '']);
          if (r.chance(0.4)) body.before = r.pick(['a', 'b', 'F', 'G', 'zz', null]);
          if (r.chance(0.3)) body.order = r.pick([['c', 'a', 'b'], ['b', 'b', 'q'], [1], 'x']);
          step.body = r.chance(0.03) ? r.pick([[], 'x', null]) : body;
        } else if (kind === 'view') {
          step.prune = r.chance(0.7);
          if (r.chance(0.5)) step.read_at = now - r.pick([0, 5, 100]);
        } else if (kind === 'carry') {
          step.source = r.pick([['a', 1], ['b', 2], ['a', 0]]);
          step.target = r.pick([['a', 11], ['e', 5], ['b', 2]]);
          step.saved = r.pick([null, {}, {label: 'S', folder: 'F', rank: 1}, {label: 5, rank: -1}, {rank: 0}]);
        } else {
          step.name = r.pick(['a', 'b', 'e']);
          step.created = r.pick([1, 2, 5, 11]);
        }
        steps.push(step);
      }
      const initial = r.chance(0.3) ? r.pick([
        JSON.stringify({folders: ['F', ' G ', 'F', 5, ''], sessions: {a: {created: 1, label: ' A\u0085 ', folder: 'F', x: 1},
          b: {created: 0}, q: 5, e: {created: 5, bound_at: 5000}}, order: ['b', 'a', 'q', 7, 'a'], extra: true}),
        'not json', JSON.stringify({folders: 'x'}), JSON.stringify([1]), '']) : null;
      cases.push({initial, steps});
    }
    check('organize.json', {input: cases, output: python(ORGANIZE_PROBE, cases)});
  });
});

// ------------------------------------------------------------------- management

const MANAGEMENT_PROBE = `
import management, pathlib
management.FILE = pathlib.Path(SCRATCH) / "conf" / "management-sessions.json"
real_write = management.fsutil.atomic_write
out = []
for case in INPUT:
    management.reset_for_tests()
    management.FILE.parent.mkdir(parents=True, exist_ok=True)
    if management.FILE.exists():
        management.FILE.unlink()
    if case.get("initial") is not None:
        management.FILE.write_text(case["initial"])
    steps = []
    for step in case["steps"]:
        def failing(*a, **k):
            raise OSError("refused")
        management.fsutil.atomic_write = failing if step.get("fail") else real_write
        result = management.snapshot(step["mesh"], step["external"], step["listed"], step["recovery"],
                                     now=step["now"], order=step.get("order"))
        steps.append({"result": result,
                      "file": management.FILE.read_text() if management.FILE.exists() else None})
    management.fsutil.atomic_write = real_write
    out.append(steps)
print(json.dumps(out))
`;

describe('management', () => {
  test('snapshot sequences match Python', () => {
    const r = rng(7);
    const KEEP = 14 * 86400;
    const cases = [];
    for (let c = 0; c < 120; c++) {
      let now = 2_000_000;
      let order = 0;
      const steps = [];
      for (let i = 0; i < 2 + r.int(9); i++) {
        now += r.pick([1, 10, 100, KEEP, 5]);
        order += r.pick([1, 1, -2]);
        const mesh = Array.from({length: r.int(4)}, () => {
          const s: Record<string, unknown> = {name: r.pick(['a', 'b', 'c', 'bad name']), created: r.pick([1, 2, 3, 2.0, 'x', true]),
            known_agent: r.pick(['claude', 'codex', 'pi', 'agy', null])};
          if (r.chance(0.8)) s.agent = r.pick([{status: r.pick(['busy', 'idle', 'waiting', 'shell', 'odd'])}, 'x', {}]);
          return s;
        });
        if (r.chance(0.05)) mesh.push('junk' as any);
        const external = r.chance(0.5) ? [{agent: {type: 'codex', status: 'busy'}}, 'x', {agent: 'y'}] : [];
        const recovery = r.chance(0.4) ? [
          {name: r.pick(['a', 'b']), created: r.pick([1, 2]), agent_type: r.pick(['claude', 'zz']), lost_at: now - r.pick([0, 10, KEEP + 1, -5])},
          {name: 'a', created: 1, lost_at: now - 3}, 'bad'] : [];
        const step: Record<string, unknown> = {mesh, external, listed: r.chance(0.8), recovery, now, fail: r.chance(0.15)};
        if (r.chance(0.6)) step.order = order;
        steps.push(step);
      }
      const initial = r.chance(0.3) ? r.pick([
        JSON.stringify({version: 1, observed_stops: [
          {name: 'z', created: 9, observed_stopped_at: 2_000_000 - 5, agent_type: 'codex', last_observed_agent_status: 'idle'},
          {name: 'z', created: 9, observed_stopped_at: 2_000_000 - 1},
          {name: 'y', created: 1, observed_stopped_at: 2_000_000 + 99999999},
          {name: 'old', created: 1, observed_stopped_at: 1}, 'junk']}),
        'not json', JSON.stringify({observed_stops: 'x'})]) : null;
      cases.push({initial, steps});
    }
    // The caps: more witnessed stops, and more recoveries, than the ledger keeps.
    for (const count of [199, 200, 205]) {
      const mesh = Array.from({length: count}, (_, i) => ({name: `s${i}`, created: 1 + (i % 5), known_agent: 'codex'}));
      const recovery = Array.from({length: count}, (_, i) => ({name: `r${i}`, created: 1 + (i % 3), lost_at: 2_000_000 - i}));
      cases.push({initial: null, steps: [
        {mesh, external: [], listed: true, recovery: [], now: 2_000_000, order: 1},
        {mesh: [], external: [], listed: true, recovery: [], now: 2_000_010, order: 2},
        {mesh: [], external: [], listed: true, recovery, now: 2_000_020, order: 3},
        {mesh: [], external: [], listed: false, recovery, now: 2_000_030}]});
    }
    check('management.json', {input: cases, output: python(MANAGEMENT_PROBE, cases)});
  });
});

// ------------------------------------------------------------------- accountswitch

const ACCOUNT_PROBE = `
import accountswitch, pathlib
S = SCRATCH
def sub(x):
    if isinstance(x, str):
        return x.replace("$S", S)
    if isinstance(x, list):
        return [sub(v) for v in x]
    if isinstance(x, dict):
        return {k: sub(v) for k, v in x.items()}
    return x
def attempt(f):
    try:
        return {"ok": f()}
    except accountswitch.UnboundDefault as e:
        return {"error": str(e)}
res = {"default": [attempt(lambda c=c: accountswitch.default_context(c["kind"], c["environ"])) for c in INPUT["default"]],
       "proc": []}
for case in INPUT["proc"]:
    root = pathlib.Path(S) / ("tree%d" % len(res["proc"]))
    for d in sub(case["dirs"]):
        pathlib.Path(d.replace("$T", str(root))).mkdir(parents=True, exist_ok=True)
    for rel, text in case["files"].items():
        p = root / "proc" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(sub(text).replace("$T", str(root)).encode("utf-8"))
    proc = root / "proc"
    proc.mkdir(parents=True, exist_ok=True)
    def fix(x):
        return sub(x).replace("$T", str(root)) if isinstance(x, str) else [fix(v) for v in x] if isinstance(x, list) else x
    calls = []
    for call in case["calls"]:
        if call["op"] == "env":
            calls.append(attempt(lambda: list(accountswitch.process_environment(call["pid"], set(call["selected"]), proc))))
        elif call["op"] == "default":
            found = attempt(lambda: accountswitch.process_default_context(call["kind"], call["pid"], proc))
            if "ok" in found and S in found["ok"]["root"]:
                found["ok"]["context_revision"] = "<digest of a scratch path>"
            calls.append(found)
        elif call["op"] == "idle":
            calls.append({"ok": accountswitch.opencode_profiles_idle([fix(r) for r in call["roots"]], proc)})
        elif call["op"] == "peer":
            try:
                _, identity = accountswitch.process_environment(call["pid"], (), proc)
            except accountswitch.UnboundDefault as e:
                calls.append({"error": str(e)})
                continue
            real = accountswitch.process_environment
            accountswitch.process_environment = lambda pid, sel, root=proc: real(pid, sel, root)
            try:
                calls.append({"ok": accountswitch.opencode_resume_peer_matches(identity, call["observed"], call["shell_pid"],
                                                                              call["profile"], call["unset"])})
            finally:
                accountswitch.process_environment = real
    res["proc"].append(calls)
print(json.dumps(res))
`;

const ROUTE_PROBE = `
import accountswitch, asyncio, os, socket, threading
# The real readers, over real Unix sockets whose peer is this process (its own /proc entry is the identity).
_, identity = accountswitch.process_environment(os.getpid(), ())
private = os.path.join(SCRATCH, "private")
os.mkdir(private, 0o700)
def route(i, wire):
    address = os.path.join(private, "r%d.sock" % i)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(address)
    server.listen(1)
    def serve():
        conn, _ = server.accept()
        try:
            conn.sendall(wire.encode())
        finally:
            conn.close()
    t = threading.Thread(target=serve)
    t.start()
    try:
        found = accountswitch.read_opencode_route(address, identity)
    finally:
        t.join()
        server.close()
    return None if found is None else list(found)
async def resume(i, case):
    address = os.path.join(private, "s%d.sock" % i)
    found = []
    async def handler(reader, writer):
        found.append(await accountswitch.read_opencode_resume_report(reader, writer, case["operation"], case["conversation"]))
        writer.close()
    server = await asyncio.start_unix_server(handler, path=address)
    async with server:
        reader, writer = await asyncio.open_unix_connection(address)
        writer.write(case["wire"].encode())
        await writer.drain()
        await reader.read()
        writer.close()
    return found[0] is not None
async def resumes():
    return [await resume(i, c) for i, c in enumerate(INPUT["resume"])]
print(json.dumps({"route": [route(i, w) for i, w in enumerate(INPUT["route"])], "resume": asyncio.run(resumes())}))
`;

function statLine(pid: number, start: string, state = 'S', comm = 'opencode') {
  // pid (comm) state then fields; the start time is field 22 overall, the 20th after the comm.
  const after = [state, ...Array.from({length: 18}, (_, i) => String(i + 1)), start, '0', '0'];
  return `${pid} (${comm}) ${after.join(' ')}\n`;
}

describe('accountswitch', () => {
  test('default contexts and procfs reads match Python', () => {
    const r = rng(8);
    const def = [];
    for (let i = 0; i < 200; i++) {
      const environ: Record<string, string> = {};
      if (r.chance(0.8)) environ.HOME = r.pick(['/home/u', '/', 'rel', '', '/home/u/']);
      if (r.chance(0.4)) environ.CODEX_HOME = r.pick(['/c', 'rel', '', '/a\u0000b']);
      if (r.chance(0.4)) environ.CLAUDE_CONFIG_DIR = r.pick(['/k', 'rel', '']);
      if (r.chance(0.15)) environ[r.pick(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK'])] = r.pick(['', 'x']);
      def.push({kind: r.pick(['codex', 'claude', 'pi']), environ});
    }
    const proc = [];
    for (let c = 0; c < 150; c++) {
      const files: Record<string, string> = {};
      const dirs = ['$T/data1', '$T/data2', '$T/home/.local/share'];
      const pids = r.chance(0.4) ? [101] : [101, 102, 103];
      for (const pid of pids) {
        if (r.chance(0.1)) continue;
        files[`${pid}/stat`] = r.chance(0.05) ? 'garbage' : statLine(pid, r.pick(['5000', '6000']), r.pick(['S', 'S', 'Z', 'R']));
        files[`${pid}/comm`] = r.pick(['opencode\n', 'bash\n', 'opencode']);
        const env = [];
        if (r.chance(0.7)) env.push(`HOME=${r.pick(['$T/home', 'rel', '/nowhere'])}`);
        if (r.chance(0.6)) env.push(`XDG_DATA_HOME=${r.pick(['$T/data1', '$T/data1', '$T/data2', '$T/missing', 'rel', '$T/data1/file'])}`);
        if (r.chance(0.1)) env.push('OPENCODE_DB=/x');
        if (r.chance(0.3)) env.push(`CODEX_HOME=${r.pick(['/c', 'rel'])}`);
        if (r.chance(0.1)) env.push('HOME=/dup');
        if (r.chance(0.2)) env.push(`OPENAI_API_KEY=${r.pick(['', 'k'])}`);
        env.push('NOEQUALS', 'OTHER=1');
        files[`${pid}/environ`] = env.join('\u0000') + (r.chance(0.5) ? '\u0000' : '');
      }
      if (r.chance(0.3)) files['data1/file'] = 'x';
      if (r.chance(0.2)) files['007/stat'] = statLine(7, '1');
      const calls = [];
      for (let i = 0; i < 6; i++) {
        const op = r.pick(['env', 'default', 'idle', 'peer']);
        const pid = r.pick([...pids, 0, 999]);
        if (op === 'env') calls.push({op, pid, selected: r.pick([['HOME'], ['HOME', 'XDG_DATA_HOME', 'OTHER'], [], ['NOEQUALS']])});
        if (op === 'default') calls.push({op, pid, kind: r.pick(['codex', 'claude', 'pi'])});
        if (op === 'idle') calls.push({op, roots: r.pick([['$T/data1'], ['$T/data2', '$T/data1'], ['$T/missing'], []])});
        if (op === 'peer') {
          const observed: Record<string, unknown> = {pid: r.chance(0.8) ? pid : 5, sid: 42, comm: r.pick(['opencode', 'node']),
            pgrp: r.pick([9, 0, true, '9']), tpgid: r.pick([9, 8]), incarnation: r.pick(['5000', '6000'])};
          calls.push({op, pid, observed, shell_pid: r.pick([42, 43]),
            profile: r.pick([{}, {HOME: '$T/home'}, {OTHER: '1'}]), unset: r.pick([[], ['OPENAI_API_KEY'], ['OPENCODE_DB']])});
        }
      }
      proc.push({files, dirs, calls});
    }
    // A lone OpenCode process on a store: idle only when that store is not one of the roots.
    for (const xdg of ['$T/data1', '$T/data2', '$T/home/.local/share', null]) {
      for (const roots of [['$T/data1'], ['$T/data2'], ['$T/home/.local/share', '$T/data2'], []]) {
        const env = ['HOME=$T/home', ...(xdg ? [`XDG_DATA_HOME=${xdg}`] : [])];
        proc.push({files: {'101/stat': statLine(101, '5000'), '101/comm': 'opencode\n', '101/environ': env.join('\u0000')},
          dirs: ['$T/data1', '$T/data2', '$T/home/.local/share'], calls: [{op: 'idle', roots}]});
      }
    }
    const input = {default: def, proc};
    check('accountswitch.json', {input, output: python(ACCOUNT_PROBE, input)});
  });

  test('OpenCode report lines match Python', () => {
    const route = ['{"session": "ses_abc", "activity": null}\n', '{"session": "ses_abc", "activity": "idle"}\n',
      '{"session": "ses_abc", "activity": "idle"}', '{"session": "ses_", "activity": null}\n',
      '{"session": "ses_abc", "activity": "sleeping"}\n', '{"session": "ses_abc", "activity": null, "x": 1}\n',
      '{"session": "ses_abc", "session": "ses_def", "activity": "running"}\n', `{"session": "ses_${'a'.repeat(97)}", "activity": null}\n`,
      '[1]\n', 'nope\n', `{"session": "ses_abc", "activity": "pending"}${' '.repeat(250)}\n`, '{"session": 5, "activity": null}\n'];
    const resume = [
      {wire: '{"operation": "resume", "session": "ses_x"}\n', operation: 'resume', conversation: 'ses_x'},
      {wire: '{"session": "ses_x", "operation": "resume"}\n', operation: 'resume', conversation: 'ses_x'},
      {wire: '{"operation": "resume", "session": "ses_y"}\n', operation: 'resume', conversation: 'ses_x'},
      {wire: '{"operation": "resume", "session": "ses_x", "x": 1}\n', operation: 'resume', conversation: 'ses_x'},
      {wire: `{"operation": "resume", "session": "ses_x"}${' '.repeat(600)}\n`, operation: 'resume', conversation: 'ses_x'},
      {wire: 'garbage\n', operation: 'resume', conversation: 'ses_x'},
    ];
    const input = {route, resume};
    check('accountswitch-reports.json', {input, output: python(ROUTE_PROBE, input)});
  });
});
