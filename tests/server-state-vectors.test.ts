// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml library `mesh_server_state` (ocaml/server_state): the scenarios below are
// generated from a fixed seed, run through the real Python modules (notify.py, signalbus.py, wakestate.py,
// sessionrequests.py) with `python3 -I` from a scratch directory, and compared with the vectors committed in
// ocaml/server_state/test/vectors, which `dune runtest server_state` (from `ocaml/`) replays through the OCaml code. So the two
// implementations cannot drift apart. Regenerate the committed files with MESH_WRITE_VECTORS=1.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'server_state', 'test', 'vectors');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';

/** Run a probe script with the repository's modules importable, from a fresh scratch directory. */
function python(script: string, input: unknown): any {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'server-state-'));
  try {
    const output = execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(REPO)})
SCRATCH = ${JSON.stringify(scratch)}
INPUT = json.load(sys.stdin)
def special(x):
    if isinstance(x, dict) and set(x) == {"$float"}:
        return float(x["$float"])
    if isinstance(x, dict) and set(x) == {"$pairs"}:
        return {k: special(v) for k, v in x["$pairs"]}
    if isinstance(x, dict):
        return {k: special(v) for k, v in x.items()}
    if isinstance(x, list):
        return [special(v) for v in x]
    return x
${script}`], {
      cwd: scratch, input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 1 << 28,
      env: {PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch},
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

function check(name: string, vector: unknown) {
  const file = path.join(DIR, name);
  if (WRITE) {
    fs.mkdirSync(DIR, {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(vector)}\n`);
    return;
  }
  // compared as written: JSON has no -0, so a -0.0 of Python reads back as 0
  assert.deepStrictEqual(JSON.parse(JSON.stringify(vector)), JSON.parse(fs.readFileSync(file, 'utf8')));
}

// ------------------------------------------------------------------- notify

const NOTIFY_PROBE = `
import notify
res = {"cases": [], "clip": [], "wires": []}
for case in INPUT["cases"]:
    watcher = notify.Watcher()
    res["cases"].append([watcher.changes(special(step["data"]), now=step["now"]) for step in case["steps"]])
res["clip"] = [notify._clip(c["text"], c["n"]) for c in INPUT["clip"]]
res["wires"] = [{"minimal": notify.minimal(e), "detailed": notify.detailed(e)} for e in INPUT["events"]]
print(json.dumps(res))
`;

function notifyVector() {
  const r = rng(11);
  const ids = ['a', 'b', 'c', 'd'];
  const session = (id: string) => {
    const agent: Record<string, unknown> = {};
    if (r.chance(0.9)) agent.status = r.pick(['waiting', 'busy', 'idle', 'idle', 'busy', 'shell', '?', 'weird', null]);
    if (r.chance(0.7)) agent.type = r.pick(['claude', 'codex', 'claude', 'other', '', null]);
    if (r.chance(0.5)) agent.said = r.pick(['done', 'please look', '', null, 'x'.repeat(200), 'a b c']);
    if (r.chance(0.5)) agent.waiting_for = r.pick(['input needed', 'Bash', '', null]);
    if (r.chance(0.3)) agent.title = r.pick(['Generated title', '', null]);
    if (r.chance(0.3)) agent.name = r.pick(['claude-1', '', null]);
    const s: Record<string, unknown> = {id};
    if (r.chance(0.8)) s.agent = r.chance(0.05) ? {} : agent;
    if (r.chance(0.3)) s.label = r.pick(['Mine', '', null]);
    if (r.chance(0.3)) s.name = r.pick(['n-' + id, '']);
    return s;
  };
  const cases = [];
  for (let c = 0; c < 60; c++) {
    let now = r.pick([1000, 0, 5.5]);
    const steps = [];
    const length = 5 + r.int(35);
    for (let i = 0; i < length; i++) {
      now += r.pick([0, 1, 1, 5, 10, 29, 31, 60, 61, 100, -10]);
      const mesh: unknown[] = [], external: unknown[] = [];
      for (const id of ids) {
        if (r.chance(0.8)) (r.chance(0.8) ? mesh : external).push(session(id));
        if (r.chance(0.05)) mesh.push(session(id));
      }
      const data: Record<string, unknown> = {};
      if (r.chance(0.97)) data.mesh = mesh;
      if (r.chance(0.9)) data.external = external;
      steps.push({now, data});
    }
    cases.push({steps});
  }
  const texts = ['', 'plain', '  lots   of\t\nspace  ', 'x'.repeat(61), 'x'.repeat(60), 'é'.repeat(70), '😀'.repeat(61),
    'a  b c　d\u0085e\u001ff', 'a​b', 'tab\tsep', ' '.repeat(5), 'w '.repeat(100)];
  const clip = [];
  for (const text of texts) for (const n of [1, 2, 5, 60, 140]) clip.push({text, n});
  const events = [];
  for (const kind of ['waiting', 'question', 'finished']) {
    for (const label of ['Mine', 'é'.repeat(70), 'a  b']) {
      for (const detail of [null, 'text', 'x'.repeat(300), ' spaced  out ']) {
        events.push({id: 'sid', kind, label, full_label: label + ' full', type: r.pick(['claude', 'codex', 'agent']), detail});
      }
    }
  }
  const input = {cases, clip, events};
  const out = python(NOTIFY_PROBE, input);
  return {input, expected: out};
}

// ---------------------------------------------------------------- signalbus

function signalVector() {
  const r = rng(22);
  const envelope = () => {
    const id = r.pick(['b1', 'b2', 'b3', 'b4', 'b5', 'é']);
    const e: Record<string, any> = {
      v: 0, type: 'board.updated', source: id, object: {kind: 'board', id, version: r.int(5)}, at: r.pick([1, 2.5, 100, -3]),
    };
    if (r.chance(0.3)) {
      const m = r.int(18);
      if (m === 0) e.v = r.pick([1, false, true, {$float: '0.0'}, '0', null]);
      if (m === 1) e.type = r.pick(['board.changed', null, 3]);
      if (m === 2) e.source = r.pick(['other', 4, null]);
      if (m === 3) e.object.kind = r.pick(['doc', null]);
      if (m === 4) e.object.version = r.pick([-1, true, false, 1.5, {$float: '2.0'}, '3', null]);
      if (m === 5) e.at = r.pick([true, false, '1', null, {$float: 'nan'}, {$float: 'inf'}, {$float: '-inf'}]);
      if (m === 6) e.extra = 1;
      if (m === 7) delete e.at;
      if (m === 8) delete e.object.version;
      if (m === 9) e.object.extra = 1;
      if (m === 10) delete e.source;
      if (m === 11) return r.pick([null, [], 'x', 3, {}]);
      if (m === 12) e.object = r.pick([null, 'b1', []]);
      if (m === 13) e.object.id = r.pick([7, null]);
      if (m === 14) e.v = false;
      if (m === 15) e.at = {$float: '1e308'};
      if (m === 16) e.at = 12345678901;
      if (m === 17) e.object.version = 123456789012;
    }
    return e;
  };
  const cases = [];
  for (let c = 0; c < 50; c++) {
    const limit = r.pick([1, 2, 3, 5, 256]);
    const ops = [];
    for (let i = 0; i < 20 + r.int(30); i++) {
      const k = r.int(12);
      if (k < 7) ops.push({op: 'publish', envelope: envelope(), identity: r.int(6)});
      else if (k === 7) ops.push({op: 'snapshot'});
      else if (k === 8) ops.push({op: 'discard', type: r.pick(['board.updated', 'board.updated', 'x']), kind: r.pick(['board', 'board', 'y']), id: r.pick(['b1', 'b2', 'b3', 'zz'])});
      else if (k === 9 || k === 10) ops.push({op: 'discard_if', below: r.int(7)});
      else ops.push({op: 'clear'});
    }
    cases.push({limit, ops});
  }
  const limits = [0, -1, 1, 256, true, 1.5, '3', null];
  const input = {cases, limits};
  const out = python(`
import signalbus
res = {"cases": [], "limits": []}
for value in INPUT["limits"]:
    try:
        signalbus.Registry(value)
        res["limits"].append("ok")
    except ValueError:
        res["limits"].append("invalid")
for case in INPUT["cases"]:
    registry = signalbus.Registry(case["limit"])
    log = []
    for op in case["ops"]:
        kind = op["op"]
        if kind == "publish":
            try:
                registry.publish(special(op["envelope"]), identity=op["identity"])
                result = "ok"
            except ValueError:
                result = "invalid"
        elif kind == "snapshot":
            result = None
        elif kind == "discard":
            result = registry.discard(op["type"], op["kind"], op["id"])
        elif kind == "discard_if":
            result = registry.discard_if(lambda ref, ident, below=op["below"]: ident < below)
        else:
            registry.clear()
            result = None
        log.append({"result": result, "snapshot": registry.snapshot()})
    res["cases"].append(log)
print(json.dumps(res))
`, input);
  return {input, expected: out};
}

// ---------------------------------------------------------------- wakestate

function wakeVector() {
  const r = rng(33);
  const entry = () => {
    const e: Record<string, any> = {name: r.pick(['alpha', 'beta', 'gamma']), created: r.pick([1, 2.5, 3, 10]), id: 'n' + r.int(9), at: r.pick([5, 6.5]), state: r.pick(['sent', 'confirmed', 'unconfirmed'])};
    if (r.chance(0.12)) {
      const m = r.int(9);
      if (m === 0) e.state = r.pick(['other', 3, null]);
      if (m === 1) e.created = r.pick(['1', true, null]);
      if (m === 2) e.name = r.pick([1, null]);
      if (m === 3) e.at = r.pick([false, 'x', null]);
      if (m === 4) e.id = r.pick([5, null]);
      if (m === 5) delete e.at;
      if (m === 6) return r.pick([null, 'x', [], 4]);
      if (m === 7) delete e.name;
      if (m === 8) e.extra = 1;
    }
    return e;
  };
  const cases = [];
  for (let c = 0; c < 150; c++) {
    const now = r.pick([100, 5, 1000.5]);
    const kind = r.pick(['text', 'text', 'text', 'text', 'missing', 'garbage', 'array', 'directory']);
    let text: string | null = null;
    if (kind === 'text') {
      const state: Record<string, any> = {version: r.pick([1, 1, 2])};
      const n = r.chance(0.03) ? r.pick([1024, 1025]) : r.pick([0, 1, 2, 3, 3]);
      state.lines = Array.from({length: n}, entry);
      if (r.chance(0.05)) state.lines = r.pick([null, {}, 'x', 3]);
      if (r.chance(0.05)) delete state.lines;
      if (r.chance(0.4)) state.doubt_before = r.pick([0, 3, 4, 50, 100, 5000, -2.5, 'x', null, true]);
      text = JSON.stringify(state);
    } else if (kind === 'garbage') text = r.pick(['not json', '', '{"lines": [', '\u0000']);
    else if (kind === 'array') text = r.pick(['[]', '3', '"x"', 'null']);
    const ops = [];
    for (let i = 0; i < r.int(8); i++) {
      const k = r.int(5);
      if (k < 3) ops.push({op: 'doubted', name: r.pick(['alpha', 'beta', 'zeta']), created: r.pick([1, 2.5, 3, 10, 200]), now: now + r.int(50)});
      else if (k === 3) ops.push({op: 'directory', mode: r.pick(['open', 'private', 'removed'])});
      else ops.push({op: 'doubted', name: 'alpha', created: 1, now: now - 5});
    }
    cases.push({now, directory: r.pick(['private', 'private', 'private', 'open']), file: kind, text, ops});
  }
  const input = {cases};
  const out = python(`
import json, os, shutil, tempfile
import wakestate

class Store(wakestate.LineStore):
    def __init__(self, directory, now):
        self.now = now
        super().__init__(directory)

    def _clock(self):
        return self.now

res = {"cases": []}
for case in INPUT["cases"]:
    directory = tempfile.mkdtemp(dir=SCRATCH)
    os.chmod(directory, 0o700 if case["directory"] == "private" else 0o755)
    path = os.path.join(directory, wakestate.STATE_FILE)
    if case["file"] == "directory":
        os.mkdir(path)
    elif case["text"] is not None:
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(case["text"])
        os.chmod(path, 0o600)
        os.utime(path, ns=(0, 0))
    store = Store(directory, case["now"])
    saved = os.path.isfile(path) and os.stat(path).st_mtime_ns != 0
    written = json.load(open(path)) if saved else None
    def observe():
        return {"lines": [[n, c, l["id"], l["at"], l["state"]] for (n, c), l in store._lines.items()],
                "doubt_before": store._doubt_before, "lost": store._directory_lost}
    log = {"saved": saved, "written": written, "after_load": observe(), "ops": []}
    for op in case["ops"]:
        if op["op"] == "directory":
            if op["mode"] == "removed":
                shutil.rmtree(directory, ignore_errors=True)
            else:
                os.makedirs(directory, exist_ok=True)
                os.chmod(directory, 0o755 if op["mode"] == "open" else 0o700)
            log["ops"].append(None)
        else:
            store.now = op["now"]
            log["ops"].append({"doubted": store._doubted((op["name"], op["created"])), **observe()})
    res["cases"].append(log)
print(json.dumps(res))
`, input);
  return {input, expected: out};
}

// --------------------------------------------------------- sessionrequests

const HEX = (c: string, n: number) => c.repeat(n);
const PAD = (prefix: string, n: number, width: number) => prefix + String(n).padStart(width - prefix.length, '0');
const reqId = (k: number) => PAD('r', k, 24);
const secretFor = (k: number) => PAD('l', k, 32);

const REQUESTS_PROBE = `
import json, math, os, sqlite3, tempfile
import sessionrequests

def plain(x):
    # JSON has no NaN or infinity: carry them as the "$float" marker of the inputs
    if isinstance(x, float) and not math.isfinite(x):
        return {"$float": repr(x)}
    if isinstance(x, dict):
        return {k: plain(v) for k, v in x.items()}
    if isinstance(x, list):
        return [plain(v) for v in x]
    return x

CURRENT = [0]
def token_urlsafe(n):
    prefix, width = ("r", 24) if n == 18 else ("l", 32)
    return prefix + str(CURRENT[0]).zfill(width - 1)
sessionrequests.secrets.token_urlsafe = token_urlsafe

def target(op):
    return ("r" + str(op["ref"]).zfill(23)) if "ref" in op else op["id"]

def nonce(spec):
    if isinstance(spec, dict):
        return "l" + str(spec["ref"]).zfill(31)
    return spec

res = {"cases": []}
for case in INPUT["cases"]:
    sessionrequests.MAX_TERMINAL_REQUESTS = case["maxTerminal"]
    directory = tempfile.mkdtemp(dir=SCRATCH)
    path = os.path.join(directory, "requests.sqlite3")
    now = [10.0]
    protected = set()
    def open_store():
        return sessionrequests.Requests(path, clock=lambda: now[0], retain_terminal=lambda request_id: request_id in protected)
    requests = open_store()
    log = []
    for index, op in enumerate(case["ops"]):
        CURRENT[0] = op.get("idRef", index)
        kind = op["op"]
        result = None
        try:
            if kind == "create":
                source = special(op["source"])
                result = requests.create(source, op["body"], enabled_agents=set(op["enabled"]), resumable=set(op["resumable"]),
                                         current_account=op.get("current"), conversation=op.get("conversation"),
                                         switch_binding=op.get("binding"), unique_active_switch=op["unique"])
            elif kind == "claim":
                result = requests.claim(target(op), op["tab"], nonce(op["claimNonce"]) if op["claimNonce"] is not None else None)
            elif kind == "decide":
                result = requests.decide(target(op), op["approve"], nonce(op["nonce"]), approved_options=op["options"], options_revision=op["revision"])
            elif kind == "existing_decision":
                result = requests.existing_decision(target(op), op["approve"], nonce(op["nonce"]))
            elif kind == "begin":
                result = requests.begin_execution(target(op))
            elif kind == "finish":
                result = requests.finish(target(op), result=op["result"], error=op["error"], detail=special(op["detail"]))
            elif kind == "pending":
                result = requests.pending()
            elif kind == "approved":
                result = requests.approved()
            elif kind == "status":
                result = requests.status(target(op))
            elif kind == "own":
                result = requests.own(target(op), special(op["source"]))
            elif kind == "advance":
                now[0] += op["dt"]
            elif kind == "reopen":
                requests.close()
                requests = open_store()
            elif kind == "protect":
                protected.add(target(op))
            elif kind == "unprotect":
                protected.discard(target(op))
        except sqlite3.IntegrityError as exc:
            result = {"integrity": str(exc)}
        except ValueError as exc:
            result = {"error": str(exc)}
        except KeyError as exc:
            result = {"keyerror": True}
        except TypeError as exc:
            result = {"typeerror": True}
        rows = [list(row) for row in requests._db.execute("SELECT id, state FROM session_requests ORDER BY id")]
        log.append({"result": plain(result), "rows": rows})
    requests.close()
    res["cases"].append(log)
print(json.dumps(res))
`;

function requestsVector() {
  const r = rng(44);
  const sources = [
    {id: 'alpha', created: 1.0, agent: 'codex', cwd: '/work'},
    {id: 'beta', created: 2.0, agent: 'claude', cwd: '/work'},
    {id: 'gamma', created: 3.0, agent: 'pi'},
    {id: 'delta', created: 4.5, agent: 'opencode'},
    {id: 'eps', created: 5, agent: 'shell'},
  ];
  const accounts = ['default', 'work', 'other'];
  const bindingFor = (source: any, from: string, to: string) => ({
    backend: source.agent, source: {id: from, context_revision: HEX('a', 64)}, target: {id: to, context_revision: HEX('b', 64)},
    conversation: source.agent === 'opencode' ? 'ses_abc123' : 'conversation-id', agent_pid: 42, agent_start: '123456',
    ...(r.chance(0.3) ? {initiator: 'operator'} : {}),
  });
  const mutateBinding = (b: any) => {
    const m = r.int(14);
    if (m === 0) b.agent_pid = r.pick([0, -1, true, '4', 1.5]);
    if (m === 1) delete b.conversation;
    if (m === 2) b.conversation = r.pick(['short', '-bad-conv-id', 5, 'ses_']);
    if (m === 3) b.agent_start = r.pick(['', 'x1', 12, '1'.repeat(21)]);
    if (m === 4) b.backend = 'claude';
    if (m === 5) b.source.id = 'zzz';
    if (m === 6) b.target.context_revision = r.pick(['abc', HEX('A', 64), 5]);
    if (m === 7) b.extra = 1;
    if (m === 8) b.initiator = 'other';
    if (m === 9) b.source = r.pick([null, [], {id: 'x'}]);
    if (m === 10) b.conversation = 'ses_' + 'a'.repeat(97);
    if (m === 11) delete b.target;
    if (m === 12) b.source.extra = 1;
    return b;
  };
  const wellFormed = (source: any): any => {
    const k = r.int(5);
    if (k === 0) return {action: 'create', preset: r.pick(['codex', 'claude']), ...(r.chance(0.4) ? {name: 'job-1'} : {}), ...(r.chance(0.3) ? {model: 'gpt-5'} : {})};
    if (k === 1) return {action: 'restart'};
    if (k === 2) return {action: 'settings', ...(r.chance(0.7) ? {effort: r.pick(['low', 'medium', 'high'])} : {model: 'gpt-5'})};
    return {action: 'switch_account', account: r.pick(['work', 'other'])};
  };
  const genBody = (source: any) => {
    const k = r.int(40);
    const preset = r.pick(['codex', 'claude', 'codex', 'pi', 'nope', 'codex-yolo']);
    if (k < 8) return {action: 'create', preset, ...(r.chance(0.5) ? {name: r.pick(['job-1', 'a b', 'x'.repeat(49), 'ok_name', null, 5, ''])} : {}), ...(r.chance(0.4) ? {model: r.pick(['gpt-5', 'bad model', null, 3, 'm'.repeat(129), 'a:b/c'])} : {})};
    if (k < 12) return {action: 'restart', ...(r.chance(0.2) ? {model: 'x1'} : {}), ...(r.chance(0.1) ? {preset: 'codex'} : {}), ...(r.chance(0.1) ? {name: 'x'} : {})};
    if (k < 22) {
      return {action: 'switch_account', account: r.pick([...accounts, 'Bad!', '', 5, null])};
    }
    if (k < 30) {
      const body: any = {action: 'settings'};
      if (r.chance(0.6)) body.effort = r.pick(['low', 'high', 'ultra', 5, null, 'medium']);
      if (r.chance(0.6)) body.model = r.pick(['gpt-5', null, 'bad model']);
      if (r.chance(0.1)) body.name = 'zz';
      return body;
    }
    if (k === 30) return r.pick([null, [], 'x', 3, {}, {action: 5}, {action: ['create']}, {preset: 'codex'}]);
    if (k === 31) return {action: 'create', preset: 'codex', account: 'work'};
    if (k === 32) return {action: 'create', preset: 'codex', effort: 'low'};
    if (k === 33) return {action: 'create', preset: 'codex', unknown: 1};
    if (k === 34) return {action: 'create', preset: ['codex']};
    if (k === 35) return {action: 'restart', effort: 'low'};
    if (k === 36) return {action: 'switch_account', account: 'work', model: 'x'};
    return {action: 'create', preset: 'codex'};
  };
  const cases = [];
  for (let c = 0; c < 45; c++) {
    const burst = c % 15 === 7;
    const maxTerminal = r.pick([256, 256, 3, 0, 1]);
    const ops: any[] = [];
    let created: number[] = [], claims: number[] = [];
    const target = () => (created.length && r.chance(0.9) ? {ref: r.pick(created)} : {id: r.pick(['nope', '', reqId(9999)])});
    const length = burst ? 140 : 20 + r.int(30);
    for (let i = 0; i < length; i++) {
      const k = burst && i < 130 ? 0 : r.int(30);
      if (k >= 26) {
        // a whole life of one request: claim, decision, start, end
        if (!created.length) continue;
        const ref = r.pick(created);
        ops.push({op: 'claim', ref, tab: 'a'.repeat(32), claimNonce: null});
        claims.push(ops.length - 1);
        const claimIndex = ops.length - 1;
        ops.push({op: 'decide', ref, approve: r.chance(0.85), nonce: {ref: claimIndex}, options: ['--model', 'm'], revision: 'rev'});
        if (r.chance(0.3)) ops.push({op: 'existing_decision', ref, approve: r.chance(0.7), nonce: {ref: claimIndex}});
        if (r.chance(0.3)) ops.push({op: 'advance', dt: r.pick([1, 44, 46, 899, 901])});
        ops.push({op: 'begin', ref});
        if (r.chance(0.2)) ops.push({op: 'reopen'});
        if (r.chance(0.6)) ops.push({op: 'protect', ref});
        ops.push({op: 'finish', ref, error: r.chance(0.4) ? 'boom' : null, detail: r.chance(0.3) ? {rolled_back: true, error: 'shadowed'} : null, result: r.chance(0.7) ? {ok: 1, n: {b: 1, a: [1, 2]}} : null});
        continue;
      }
      if (k < 8) {
        const source = burst ? sources[r.chance(0.3) ? 0 : 1 + r.int(3)] : r.pick(sources);
        const body: any = r.chance(0.7) ? wellFormed(source) : genBody(source);
        const op: any = {op: 'create', source, body,
          enabled: r.pick([['codex'], ['codex', 'claude'], ['claude', 'pi']]),
          resumable: r.pick([['claude', 'codex'], ['claude', 'codex', 'pi', 'opencode'], ['pi'], []]),
          unique: r.chance(0.3)};
        if (r.chance(0.8)) op.current = r.chance(0.9) ? 'default' : r.pick([...accounts, 'Bad!', '']);
        if (r.chance(0.7)) op.conversation = r.pick(['conversation-id', 'conversation-id', '']);
        if (r.chance(0.7)) { op.enabled = ['codex', 'claude']; op.resumable = ['claude', 'codex', 'pi', 'opencode']; }
        if (body && body.action === 'switch_account' && r.chance(0.8)) {
          const from = op.current ?? 'default';
          op.binding = bindingFor(source, from, typeof body.account === 'string' ? body.account : 'work');
          if (r.chance(0.35)) mutateBinding(op.binding);
        } else if (r.chance(0.04)) op.binding = bindingFor(source, 'default', 'work');
        ops.push(op);
        created.push(ops.length - 1);
      } else if (k < 11) ops.push({op: 'claim', ...target(), tab: r.pick(['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'bad']),
        claimNonce: claims.length && r.chance(0.5) ? {ref: r.pick(claims)} : r.chance(0.1) ? 'wrong' : null});
      else if (k < 14) ops.push({op: 'decide', ...target(), approve: r.chance(0.7),
        nonce: claims.length && r.chance(0.8) ? {ref: r.pick(claims)} : 'wrong',
        options: r.chance(0.7) ? ['--model', 'm'] : null, revision: r.chance(0.7) ? 'rev' : null});
      else if (k < 15) ops.push({op: 'existing_decision', ...target(), approve: r.chance(0.5), nonce: claims.length ? {ref: r.pick(claims)} : 'wrong'});
      else if (k < 17) ops.push({op: 'begin', ...target()});
      else if (k < 19) ops.push({op: 'finish', ...target(), error: r.chance(0.5) ? r.pick(['boom', 'inspect']) : null,
        detail: r.chance(0.4) ? {rolled_back: true, id: 'x', ...(r.chance(0.3) ? {error: 'shadowed'} : {})} : null, result: r.chance(0.7) ? {ok: r.int(3), nested: {b: 1, a: [1, 2]}} : null});
      else if (k < 20) ops.push({op: 'pending'});
      else if (k < 21) ops.push({op: 'approved'});
      else if (k < 22) ops.push({op: 'status', ...target()});
      else if (k < 23) ops.push({op: 'own', ...target(), source: r.pick(sources)});
      else if (k < 24) ops.push({op: 'advance', dt: r.pick([0, 1, 10, 44, 45, 46, 500, 899, 900, 901, 2000])});
      else if (k < 25) ops.push({op: 'reopen'});
      else ops.push({op: r.pick(['protect', 'unprotect']), ...target()});
      if (ops[ops.length - 1].op === 'claim') claims.push(ops.length - 1);
    }
    cases.push({maxTerminal, ops});
  }
  const input = {cases};
  const out = python(REQUESTS_PROBE, input);
  return {input, expected: out};
}

// ------------------------------------------------------- targeted scenarios
// Hand-written sequences at the exact boundaries of the authority and timing rules (lease renewal, expiry
// comparisons, quotas, terminal eviction order, duplicate ids, source equality, settle and spacing delays),
// so a change of one comparison or constant in the OCaml port is caught. Same probes as above.

function notifyTimingVector() {
  type Step = {now: number; data: unknown};
  const one = (id: string, agent: unknown, extra: Record<string, unknown> = {}) => ({mesh: [{id, agent, ...extra}]});
  const cases: {steps: Step[]}[] = [];
  // "finished" only after the settle delay of the agent type, counted from the busy -> idle edge
  for (const [type, settle] of [['claude', 5], ['codex', 60], ['other', 30], [null, 30]] as const) {
    const agent = (status: string) => ({status, ...(type === null ? {} : {type}), said: 'all done'});
    cases.push({steps: [
      {now: 100, data: one('a', agent('busy'))},
      {now: 101, data: one('a', agent('busy'))},
      {now: 102, data: one('a', agent('idle'))},
      {now: 102 + settle - 1, data: one('a', agent('idle'))},
      {now: 102 + settle - 0.5, data: one('a', agent('shell'))},
      {now: 102 + settle, data: one('a', agent('idle'))},
      {now: 102 + settle + 1, data: one('a', agent('idle'))},
    ]});
    cases.push({steps: [
      {now: 100, data: one('a', agent('busy'))},
      {now: 102, data: one('a', agent('idle'))},
      {now: 102 + settle + 1, data: one('a', agent('idle'))},
    ]});
  }
  // the spacing of each kind: 30 s between two "waiting", and between two "finished", of one session
  const waiting = (said: string) => ({status: 'waiting', type: 'claude', said});
  cases.push({steps: [
    {now: 100, data: one('w', {status: 'busy', type: 'claude'})},
    {now: 101, data: one('w', waiting('q1'))},
    {now: 102, data: one('w', {status: 'busy', type: 'claude'})},
    {now: 103, data: one('w', waiting('q2'))},
    {now: 130, data: one('w', waiting('q2'))},
    {now: 130.5, data: one('w', waiting('q2'))},
    {now: 131, data: one('w', waiting('q2'))},
    {now: 132, data: one('w', waiting('q2'))},
  ]});
  const claude = (status: string) => ({status, type: 'claude', said: 'ok'});
  cases.push({steps: [
    {now: 100, data: one('d', claude('busy'))},
    {now: 101, data: one('d', claude('idle'))},
    {now: 106, data: one('d', claude('idle'))},
    {now: 107, data: one('d', claude('busy'))},
    {now: 108, data: one('d', claude('idle'))},
    {now: 135, data: one('d', claude('idle'))},
    {now: 135.5, data: one('d', claude('idle'))},
    {now: 136, data: one('d', claude('idle'))},
  ]});
  // a "finished" whose said is "" keeps that "" as its detail; a falsy agent (0.0, false, "", [], {}) is skipped
  const said = (status: string) => ({status, type: 'claude', said: ''});
  const falsy = [{id: 'z1', agent: {$float: '0.0'}}, {id: 'z2', agent: {$float: '-0.0'}}, {id: 'z3', agent: 0},
    {id: 'z4', agent: false}, {id: 'z5', agent: ''}, {id: 'z6', agent: []}, {id: 'z7', agent: {}}, {id: 'z8', agent: null}];
  cases.push({steps: [
    {now: 100, data: {mesh: [{id: 'e', agent: said('busy')}, ...falsy]}},
    {now: 101, data: {mesh: [{id: 'e', agent: said('idle')}, ...falsy]}},
    {now: 110, data: {mesh: [...falsy, {id: 'e', agent: said('idle')}]}},
  ]});
  const events = [];
  for (const kind of ['waiting', 'question', 'finished']) {
    for (const detail of ['', null, 'text']) events.push({id: 'sid', kind, label: 'L', full_label: 'Full', type: 'claude', detail});
  }
  const input = {cases, clip: [], events};
  return {input, expected: python(NOTIFY_PROBE, input)};
}

function signalDetailVector() {
  const envelope = (id: string, at: unknown) => ({v: 0, type: 'board.updated', source: id, object: {kind: 'board', id, version: 1}, at});
  const input = {ops: [
    {publish: envelope('c', 5)}, {publish: envelope('a', {$float: '5.0'})}, {publish: envelope('b', 2.5)},
    {publish: envelope('d', -3)}, {publish: envelope('e', {$float: '-0.0'})}, {publish: envelope('f', 0)},
    {publish: envelope('g', {$float: '0.0'})},
    {discard_if: ['a']}, {publish: envelope('c', {$float: '7.0'})}, {discard_if: ['zz']}, {discard_if: ['b', 'c']},
  ]};
  const expected = python(`
import math, signalbus
registry = signalbus.Registry(256)
log = []
def view():
    return [[r["object"]["id"], type(r["at"]).__name__, r["at"], math.copysign(1, r["at"]) < 0] for r in registry.snapshot()]
for op in INPUT["ops"]:
    if "publish" in op:
        registry.publish(special(op["publish"]), identity=None)
        log.append({"snapshot": view()})
    else:
        called = []
        def predicate(reference, identity, doomed=op["discard_if"]):
            called.append(reference["object"]["id"])
            return reference["object"]["id"] in doomed
        count = registry.discard_if(predicate)
        log.append({"called": called, "count": count, "snapshot": view()})
print(json.dumps(log))
`, input);
  return {input, expected};
}

function requestsAuthorityVector() {
  const enabled = ['codex', 'claude'], resumable = ['claude', 'codex', 'pi', 'opencode'];
  const src = (id: string, created: unknown = 1, agent = 'codex') => ({id, created, agent});
  const restart = (source: unknown, extra: Record<string, unknown> = {}) =>
    ({op: 'create', source, body: {action: 'restart'}, enabled, resumable, unique: false, ...extra});
  const switchTo = (source: unknown) => ({op: 'create', source, body: {action: 'switch_account', account: 'work'}, enabled, resumable,
    unique: true, current: 'default'});
  const claim = (ref: number, tab: string, claimNonce: unknown = null) => ({op: 'claim', ref, tab, claimNonce});
  const decide = (ref: number, approve: boolean, nonce: unknown) => ({op: 'decide', ref, approve, nonce, options: ['--x'], revision: 'rev'});
  const A = 'a'.repeat(32), B = 'b'.repeat(32);
  const repeat = (n: number, f: (i: number) => unknown) => Array.from({length: n}, (_, i) => f(i));
  const cases = [
    // renewal needs the same tab AND the lease secret; a lease is never extended
    {maxTerminal: 256, ops: [restart(src('s0')), claim(0, A), {op: 'advance', dt: 10}, claim(0, A, {ref: 1}), claim(0, B, {ref: 1}),
      claim(0, A, {ref: 4}), claim(0, A, 'wrong'), claim(0, A, ''), claim(0, A), claim(0, B), decide(0, true, {ref: 4}),
      decide(0, true, 'wrong'), decide(0, true, {ref: 1}), claim(0, A, {ref: 1}), {op: 'existing_decision', ref: 0, approve: true, nonce: {ref: 1}},
      {op: 'existing_decision', ref: 0, approve: false, nonce: {ref: 1}}, {op: 'existing_decision', ref: 0, approve: true, nonce: {ref: 4}}]},
    // a lease ends when its expiry is reached (<=): back to the queue, claimable by another tab, the old secret useless
    {maxTerminal: 256, ops: [restart(src('s0')), claim(0, A), {op: 'advance', dt: 44}, claim(0, B), decide(0, true, 'wrong'),
      {op: 'advance', dt: 1}, {op: 'status', ref: 0}, claim(0, B), decide(0, true, {ref: 1}), decide(0, true, {ref: 7})]},
    {maxTerminal: 256, ops: [restart(src('s0')), claim(0, A), {op: 'advance', dt: 45}, decide(0, true, {ref: 1}), {op: 'pending'}]},
    {maxTerminal: 256, ops: [restart(src('s0')), claim(0, A), {op: 'advance', dt: 45}, claim(0, A, {ref: 1})]},
    // an approval not started expires when created_at + TTL is reached (<=)
    {maxTerminal: 256, ops: [restart(src('s0')), claim(0, A), decide(0, true, {ref: 1}), {op: 'advance', dt: 899}, {op: 'approved'},
      {op: 'advance', dt: 1}, {op: 'approved'}, {op: 'status', ref: 0}, {op: 'begin', ref: 0}]},
    {maxTerminal: 256, ops: [restart(src('s0')), {op: 'advance', dt: 880}, claim(0, A), decide(0, true, {ref: 2}), {op: 'advance', dt: 20},
      {op: 'begin', ref: 0}]},
    // per-source quota (16) and global quota (128): the 17th and the 129th are refused, the global one first
    {maxTerminal: 256, ops: [...repeat(17, () => restart(src('q', 2))), restart(src('q', {$float: '2.0'})),
      {op: 'own', ref: 0, source: src('q', {$float: '2.0'})}, {op: 'own', ref: 0, source: src('q', 2)},
      {op: 'own', ref: 17, source: src('q', 2)}, {op: 'own', ref: 0, source: src('q', 3)}]},
    {maxTerminal: 256, ops: [...repeat(16, () => restart(src('o', {$float: '0.0'}))), restart(src('o', {$float: '-0.0'})),
      restart(src('o', {$float: '0.0'})), restart(src('o', 0)), ...repeat(16, () => restart(src('o', {$float: '-0.0'})))]},
    {maxTerminal: 256, ops: [...repeat(20, () => restart(src('n', {$float: 'nan'}))), {op: 'own', ref: 0, source: src('n', {$float: 'nan'})},
      ...repeat(2, () => restart(src('i', {$float: 'inf'}))), {op: 'own', ref: 21, source: src('i', {$float: 'inf'})}]},
    {maxTerminal: 256, ops: [...repeat(128, (i) => restart(src('m' + (i % 8)))), restart(src('m8')), restart(src('m0')),
      claim(0, A), decide(0, false, {ref: 130}), restart(src('m8')), restart(src('m0'))]},
    // one pending switch per incarnation: == on id, created and agent (2 == 2.0, NaN != NaN)
    {maxTerminal: 256, ops: [switchTo(src('w', 2)), switchTo(src('w', {$float: '2.0'})), switchTo(src('w', 3)),
      switchTo(src('v', {$float: 'nan'})), switchTo(src('v', {$float: 'nan'}))]},
    // terminal history keeps the newest: terminal_at DESC, then id DESC
    {maxTerminal: 1, ops: [restart(src('s0')), restart(src('s1')), claim(1, A), claim(0, A), decide(1, false, {ref: 2}),
      decide(0, false, {ref: 3}), {op: 'status', ref: 0}, {op: 'status', ref: 1}]},
    {maxTerminal: 2, ops: [restart(src('s0')), restart(src('s1')), restart(src('s2')), claim(2, A), claim(0, A), claim(1, A),
      decide(2, false, {ref: 3}), decide(0, false, {ref: 4}), decide(1, false, {ref: 5})]},
    // a duplicate id is refused (sqlite3.IntegrityError) and the stored row is kept, pruning included
    {maxTerminal: 256, ops: [restart(src('s0')), claim(0, A), decide(0, true, {ref: 1}), restart(src('s1'), {idRef: 0}),
      {op: 'begin', ref: 0}, restart(src('s1'), {idRef: 0}), {op: 'finish', ref: 0, error: null, detail: null, result: {ok: 1}},
      restart(src('s1'), {idRef: 0}), {op: 'advance', dt: 900}, restart(src('s1'), {idRef: 0}), {op: 'status', ref: 0}]},
    {maxTerminal: 256, ops: [restart(src('s0')), claim(0, A), {op: 'advance', dt: 45}, restart(src('s1'), {idRef: 0}),
      {op: 'status', ref: 0}, restart(src('s1'))]},
    {maxTerminal: 256, ops: [restart(src('s0')), {op: 'advance', dt: 900}, restart(src('s1'), {idRef: 0}), {op: 'status', ref: 0}]},
    {maxTerminal: 256, ops: [...repeat(16, () => restart(src('s2'))), restart(src('s2'), {idRef: 3}), restart(src('s3'), {idRef: 3}),
      switchTo(src('s4')), switchTo(src('s4', 1))]},
    // a repeated key inside the source or in a failure's detail keeps its last value, as a Python dict does
    {maxTerminal: 256, ops: [
      restart({...src('k'), meta: {$pairs: [['region', 'east'], ['z', 1], ['region', 'west']]}, tags: [{$pairs: [['a', 1], ['a', 2]]}]}),
      {op: 'own', ref: 0, source: {...src('k'), meta: {region: 'west', z: 1}, tags: [{a: 2}]}},
      {op: 'own', ref: 0, source: {...src('k'), meta: {region: 'east', z: 1}, tags: [{a: 2}]}}]},
    {maxTerminal: 256, ops: [
      restart(src('k')), claim(0, A), decide(0, true, {ref: 1}), {op: 'begin', ref: 0},
      {op: 'finish', ref: 0, error: 'boom', result: null,
        detail: {$pairs: [['error', 'first'], ['rolled_back', true], ['error', 'second'], ['rolled_back', false]]}},
      {op: 'status', ref: 0}]},
  ];
  const input = {cases};
  return {input, expected: python(REQUESTS_PROBE, input)};
}

describe('OCaml mesh_server_state vectors, through the Python modules', () => {
  test('notify.py: Watcher, clip, minimal and detailed', () => check('notify.json', notifyVector()));
  test('signalbus.py: Registry', () => check('signalbus.json', signalVector()));
  test('wakestate.py: LineStore load, doubt and directory watch', () => check('wakestate.json', wakeVector()));
  test('sessionrequests.py: Requests', () => check('sessionrequests.json', requestsVector()));
  test('notify.py: settle and spacing boundaries', () => check('notify-timing.json', notifyTimingVector()));
  test('signalbus.py: number kinds and discard_if order', () => check('signalbus-detail.json', signalDetailVector()));
  test('sessionrequests.py: authority and quota boundaries', () => check('sessionrequests-authority.json', requestsAuthorityVector()));
});
