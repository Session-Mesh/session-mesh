// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential vectors of the OCaml library `mesh_session_state` (ocaml/session_state): the scenarios below are
// generated from a fixed seed, run through the real server.py (EventState, _event_record, _event_body,
// _apply_reported_state, _apply_copilot_hooks, SessionsState) with `python3 -I` from a scratch directory, with its
// clocks and its random token replaced, and compared with the vectors committed in ocaml/session_state/test/vectors,
// which `dune runtest ocaml/session_state` replays through the OCaml code. Regenerate the committed files with
// MESH_WRITE_VECTORS=1.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const DIR = path.join(REPO, 'ocaml', 'session_state', 'test', 'vectors');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';

function python(script: string, input: unknown): any {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'session-state-'));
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

// The probe prelude: fixed clocks, no random token, plain helpers of the listing.
const PRELUDE = `
import asyncio, time, secrets, pathlib
import server
CLOCK = {"wall": 0.0, "mono": 0.0}
time.time = lambda: CLOCK["wall"]
time.monotonic = lambda: CLOCK["mono"]
secrets.token_hex = lambda n=0: "instance-token"
server.client_version = lambda: "cv"
pathlib.Path.home = classmethod(lambda cls: cls("/srv/user"))
def clock(wall=None, mono=None):
    if wall is not None: CLOCK["wall"] = wall
    if mono is not None: CLOCK["mono"] = mono
`;

// ---------------------------------------------------------------- hook events

const EVENT_PROBE = `${PRELUDE}
class Chunks:
    def __init__(self, data): self.data = data
    async def iter_chunked(self, n):
        for i in range(0, len(self.data), n): yield self.data[i:i + n]
class Req:
    def __init__(self, data): self.content = Chunks(data)
def body_of(item):
    data = bytes.fromhex(item["hex"]) if isinstance(item, dict) else item.encode()
    try: return {"ok": asyncio.run(server._event_body(Req(data)))}
    except server.web.HTTPException as e: return {"status": e.status, "text": "" if e.status == 413 else e.text or ""}
def record_of(item):
    clock(INPUT["now"], INPUT["steady"])
    try: return {"ok": server._event_record(item)}
    except server.web.HTTPException as e: return {"status": e.status, "text": "" if e.status == 413 else e.text or ""}
res = {"bodies": [body_of(b) for b in INPUT["bodies"]], "records": [record_of(b) for b in INPUT["records"]]}
print(json.dumps(res))
`;

const NOW = 1700000000.25;
const STEADY = 5000.5;

function detailValue(r: Rng): unknown {
  return r.pick(['x', '', 'é'.repeat(256), 'é'.repeat(257), 'a'.repeat(256), 'a'.repeat(257), true, false, null, 0, -3, 12.5, 1e300,
    9007199254740993n === 0n ? 0 : 2 ** 53, [], {}, [1], {a: 1}]);
}

function eventBody(r: Rng): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (r.chance(0.9)) body.type = r.chance(0.95) ? r.pick(['working', 'waiting_permission', 'waiting_question', 'done', 'error']) : r.pick(['x', 5, null, '', 'Done']);
  if (r.chance(0.2)) body.v = r.pick([0, 0.0, 1, true, false, '0', null, -0]);
  if (r.chance(0.5)) body.at = r.pick([NOW - 5, NOW + 30, NOW + 59.9, NOW + 61, NOW - 86399, NOW - 86401, NOW, 0, 'x', true, null, [], 5, 1e30, -1e30, NOW - 0.5]);
  if (r.chance(0.5)) body.id = r.pick(['a-b_c.d:e', 'ev1', 'ev2', 'ev3', '', 'a b', 'a'.repeat(64), 'a'.repeat(65), 5, null, 'é', 'x\n']);
  if (r.chance(0.6)) {
    const kind = r.int(10);
    if (kind < 6) {
      const d: Record<string, unknown> = {};
      const n = r.int(4);
      for (let i = 0; i < n; i++) d[r.pick(['source', 'session', 'seq', 'pid', 'hook', 'k', 'a1', 'Bad', '1a', 'x'.repeat(32), 'x'.repeat(33), '', 'é'])] = r.chance(0.5) ? detailValue(r) : r.pick(['claude', 'pi', 'agy', 'ses_abcdefgh', 1, 2, 3, 7, 5.5, 'u']);
      body.detail = d;
    } else if (kind === 6) {
      const d: Record<string, unknown> = {};
      for (let i = 0; i < 9; i++) d[`k${i}`] = i;
      body.detail = d;
    } else if (kind === 7) body.detail = {big: 'é'.repeat(256), b2: 'é'.repeat(256), b3: 'é'.repeat(256), b4: 'é'.repeat(256)};
    else body.detail = r.pick([null, [], 'x', 5, true, {}]);
  }
  if (r.chance(0.08)) body.extra = 1;
  return body;
}

function eventVector() {
  const r = rng(21);
  const bodies: unknown[] = ['{"a":1}', '[]', '', 'NaN', '{"a":NaN}', '{"a":Infinity}', '{"a":-Infinity}', '{"a":"NaN Infinity"}',
    ' {"type":"done"} ', '{"a":1,"a":2}', '{', '{"a":"\\u00e9"}', 'null', '"x"', '1', '{"a":1}{"b":2}',
    '{"a":/*c*/1}', '{"a":"x\ty"}', '{"a":"x\\ty"}', JSON.stringify({a: 'x'.repeat(8100)}), JSON.stringify({a: 'x'.repeat(8200)}),
    {hex: 'ff'}, {hex: '7b2261223a22ff227d'}, {hex: 'efbbbf7b7d'}, '{"a":' + '['.repeat(200) + ']'.repeat(200) + '}'];
  const raw8192 = '{"a":"' + 'x'.repeat(8192 - 8) + '"}';
  bodies.push(raw8192, raw8192 + ' ', ' ' + raw8192);
  const records: unknown[] = [];
  for (let i = 0; i < 600; i++) records.push(eventBody(r));
  // a detail of exactly 2048 bytes is taken, one byte more is 413 (compact UTF-8)
  for (const target of [2047, 2048, 2049, 2050]) {
    const detail: Record<string, string> = {};
    for (let k = 0; k < 3; k++) detail[`k${k}`] = '\u00e9'.repeat(256);
    search: for (let n = 0; n <= 256; n++) {
      for (let m = 0; m <= 256; m++) {
        detail.k3 = 'a'.repeat(n);
        detail.k4 = 'a'.repeat(m);
        if (Buffer.byteLength(JSON.stringify(detail)) === target) { records.push({type: 'done', detail: {...detail}}); break search; }
      }
    }
  }
  records.push({type: 'done'}, {type: 'done', at: NOW}, {type: 'working', v: 0}, {type: 'working', detail: {source: 'pi', seq: 1e300}},
    {type: 'done', at: 10 ** 17}, {type: 'done', detail: {n: 123456789012345678901234567890}});
  return {input: {bodies, records, now: NOW, steady: STEADY}, result: python(EVENT_PROBE, {bodies, records, now: NOW, steady: STEADY})};
}

const STATE_PROBE = `${PRELUDE}
from server import EventState
results = []
for scenario in INPUT["scenarios"]:
    st = EventState()
    out = []
    for op in scenario:
        kind = op["op"]
        inc = tuple(op["inc"]) if "inc" in op else None
        clock(op.get("wall"), op.get("mono"))
        if kind == "token": out.append(st.take_token(*inc))
        elif kind == "dup": out.append(st.duplicate(*inc, op["id"]))
        elif kind in ("foreign", "apply"):
            try: ev = server._event_record(op["body"])
            except server.web.HTTPException: out.append("invalid"); continue
            if kind == "foreign": out.append(st.foreign(*inc, ev, op["agent"]))
            else:
                pi = tuple(op["pi"]) if op.get("pi") else None
                out.append(st.apply(*inc, ev, pi_process=pi))
        elif kind == "current": out.append(st.current_type(*inc))
        elif kind == "idle": out.append(st.idle_since(*inc))
        elif kind == "idle_gen": out.append(st.idle_generation(*inc))
        elif kind == "still": out.append(st.still_idle(op["name"], op["generation"]))
        elif kind == "report": out.append(st.report())
        elif kind == "expose":
            mesh = json.loads(json.dumps(op["mesh"]))
            st.expose(mesh, op["raw"], prune=op["prune"])
            out.append(mesh)
    results.append(out)
print(json.dumps(results))
`;

function stateVector() {
  const r = rng(33);
  const names = ['a', 'b', 'c'];
  const nonces = ['n1', 'n2'];
  const scenarios: unknown[] = [];
  for (let s = 0; s < 120; s++) {
    let wall = NOW, mono = STEADY;
    const ops: any[] = [];
    const length = 10 + r.int(60);
    for (let i = 0; i < length; i++) {
      const step = r.pick([0, 0.01, 0.1, 0.1, 0.5, 1, 3, 100]);
      mono += step;
      wall += r.chance(0.1) ? -r.pick([0.5, 1, 1.5, 5]) : step;
      const inc = [r.pick(names), r.pick(nonces)];
      const t = r.int(16);
      const clocks = {wall, mono};
      if (t < 3) ops.push({op: 'token', inc, ...clocks});
      else if (t < 5) ops.push({op: 'dup', inc, id: r.chance(0.8) ? r.pick(['e1', 'e2', 'e3', 'e4', 'e5']) : null, ...clocks});
      else if (t < 6) ops.push({op: 'foreign', inc, body: {type: 'working', at: wall, detail: {source: r.pick(['claude', 'agy', 'pi']), session: r.pick(['s1', 's2', 5, null])}}, agent: r.pick([null, 'claude', 'agy', 'pi']), ...clocks});
      else if (t < 10) {
        const body: Record<string, unknown> = {type: r.pick(['working', 'done', 'done', 'waiting_permission', 'error']), at: wall - r.pick([0, 0, 1, 5, 30, 1000])};
        if (r.chance(0.6)) body.detail = {seq: r.pick([1, 2, 3, 4, 5, 2.5, 'x']), source: 'pi'};
        ops.push({op: 'apply', inc, body, pi: r.chance(0.3) ? [r.pick([10, 11]), r.pick([100.5, 200.5])] : null, ...clocks});
      } else if (t < 11) ops.push({op: 'current', inc, ...clocks});
      else if (t < 12) ops.push({op: 'idle', inc, ...clocks});
      else if (t < 13) ops.push({op: 'idle_gen', inc, ...clocks});
      else if (t < 14) ops.push({op: 'still', name: r.pick(names), generation: r.pick([null, 1, 2, 3, 5, 8, 13]), ...clocks});
      else if (t < 15) ops.push({op: 'report', ...clocks});
      else {
        const mesh = names.filter(() => r.chance(0.8)).map((n) => ({name: n, agent: r.pick([null, {status: 'busy'}, {status: 'idle'}, {status: 'shell'}, {status: 'waiting', waiting_for: 'permission prompt'}, {status: 'waiting', waiting_for: 'input needed'}, {status: 'waiting', waiting_for: 'x'}, {status: 'weird'}, 5, {}]), x: 1}));
        const rawList = names.filter(() => r.chance(0.7)).map((n) => ({name: n, meta: r.chance(0.9) ? {nonce: r.pick(nonces)} : r.pick([{}, null, {nonce: 5}])})); // one incarnation per name: Python's set order is not defined otherwise
        ops.push({op: 'expose', mesh, raw: rawList, prune: r.chance(0.7), ...clocks});
      }
    }
    scenarios.push(ops);
  }
  // fixed scenarios: the ordering rules
  const w = NOW, m = STEADY;
  const fixed = (body: unknown, extra: object = {}) => ({op: 'apply', inc: ['a', 'n1'], body, pi: null, wall: w, mono: m, ...extra});
  scenarios.push([fixed({type: 'done', at: w - 10}), fixed({type: 'working', at: w - 20}), fixed({type: 'done', at: w - 20}),
    fixed({type: 'working', at: w - 5}), fixed({type: 'done', at: w - 6}), {op: 'current', inc: ['a', 'n1'], wall: w, mono: m},
    {op: 'idle', inc: ['a', 'n1'], wall: w, mono: m}, {op: 'idle', inc: ['a', 'n1'], wall: w - 5, mono: m + 10}]);
  // the id ring forgets only after 64 values; the bucket has a 30 event burst, then refills
  const ring: any[] = [];
  for (let i = 0; i < 64; i++) ring.push({op: 'dup', inc: ['a', 'n1'], id: `e${i}`, wall: w, mono: m});
  ring.push({op: 'dup', inc: ['a', 'n1'], id: 'e0', wall: w, mono: m}, {op: 'dup', inc: ['a', 'n1'], id: 'e64', wall: w, mono: m},
    {op: 'dup', inc: ['a', 'n1'], id: 'e0', wall: w, mono: m}, {op: 'dup', inc: ['a', 'n1'], id: 'e1', wall: w, mono: m},
    {op: 'dup', inc: ['a', 'n2'], id: 'e1', wall: w, mono: m});
  scenarios.push(ring);
  const bucket: any[] = [];
  for (let i = 0; i < 32; i++) bucket.push({op: 'token', inc: ['a', 'n1'], wall: w, mono: m});
  for (const dt of [0.05, 0.1, 0.1, 0.25, 1, 3, 100]) bucket.push({op: 'token', inc: ['a', 'n1'], wall: w, mono: m + dt}, {op: 'token', inc: ['a', 'n1'], wall: w, mono: m + dt});
  scenarios.push(bucket);
  // agy pins the first conversation it reports; one without a conversation is refused once one is pinned
  const agy = (session: unknown) => ({op: 'foreign', inc: ['a', 'n1'], body: {type: 'working', detail: {source: 'agy', session}}, agent: 'agy', wall: w, mono: m});
  scenarios.push([agy(null), agy('s1'), agy('s2'), agy(null), agy('s1'), agy(5), {...agy('s3'), inc: ['a', 'n2']}, {...agy('s3'), inc: ['a', 'n2']},
    {...agy('s1'), agent: 'claude'}, {...agy('s1'), agent: null}, {...agy('s1'), agent: 'pi'}]);
  const input = {scenarios};
  return {input, result: python(STATE_PROBE, input)};
}

// ---------------------------------------------------------------- reported state

const REPORTED_PROBE = `${PRELUDE}
out = {"quiet": [], "meshes": []}
for raw in INPUT["quiet"]:
    import io, contextlib
    with contextlib.redirect_stdout(io.StringIO()):
        out["quiet"].append(server._agy_quiet_seconds(raw))
for case in INPUT["meshes"]:
    clock(case["now"], 0)
    server.AGY_QUIET_SECONDS = case["quiet"]
    mesh = json.loads(json.dumps(case["mesh"]))
    server._apply_reported_state(mesh)
    first = json.loads(json.dumps(mesh))
    server._apply_copilot_hooks(mesh)
    out["meshes"].append({"state": first, "both": mesh})
print(json.dumps(out))
`;

function reportedVector() {
  const r = rng(55);
  const uuid = () => r.pick(['0aaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '11111111-2222-3333-4444-555555555555', 'AAAAAAAA-bbbb-cccc-dddd-eeeeeeeeeeee', 'not-a-uuid', '']);
  const kinds = ['pi', 'opencode', 'gemini', 'agy', 'vibe', 'copilot', 'claude', 'codex'];
  const quiet = [null, '', '  ', '30', '1', '600', '0.5', '601', 'abc', '1e2', ' 7.5 ', '-5', 'inf', 'nan', '1_0', '+5', '5.', '.5', '1e400', '0x10'];
  const meshes: unknown[] = [];
  const now = 1700000100;
  for (let i = 0; i < 400; i++) {
    const mesh = [];
    const count = 1 + r.int(3);
    for (let j = 0; j < count; j++) {
      const kind = r.pick(kinds);
      const agent: Record<string, unknown> = {type: kind};
      if (r.chance(0.7)) agent.pid = r.pick([10, 11, 12, 0, -1, 10.0]);
      if (r.chance(0.6)) agent.started = r.pick([now - 100, now - 5, now, now + 5, 0, -1, 'x', null]);
      if (r.chance(0.6)) agent.foreground = r.pick([true, false, null, 1]);
      if (r.chance(0.7)) agent.status = r.pick(['busy', 'idle', 'waiting', 'shell']);
      if (r.chance(0.3)) agent.waiting_for = r.pick(['permission prompt', 'input needed', null]);
      if (r.chance(0.4)) agent.session_id = r.pick([null, uuid(), 'old']);
      const entry: Record<string, unknown> = {name: `s${j}`, agent: r.chance(0.95) ? agent : r.pick([null, 'x', []])};
      if (r.chance(0.85)) {
        const detail: Record<string, unknown> = {};
        if (r.chance(0.7)) detail.session = r.chance(0.7) ? r.pick([uuid(), 'ses_abcdefgh', 'ses_abcdefghij', 'ses_short', 'abcdefgh', 'a1b2c3d4_e5', 'ab', 'x'.repeat(65), 'ses_' + 'a'.repeat(61), 'ses_' + 'a'.repeat(60)]) : r.pick([5, null]);
        if (r.chance(0.6)) detail.source = r.pick(['pi', 'claude', 5]);
        if (r.chance(0.6)) detail.pid = r.pick([10, 11, 10.0, '10', true, 0]);
        if (r.chance(0.5)) detail.seq = r.pick([1, 5, 0, -1, 2.5, true]);
        if (r.chance(0.5)) detail.hook = r.pick(['pi_activity', 'other']);
        const hook: Record<string, unknown> = {type: r.pick(['working', 'done', 'waiting_permission', 'waiting_question', 'error', 'x', 5]), at: now - 10};
        if (r.chance(0.9)) hook.received = r.pick([now - 200, now - 50, now - 3, now - 1, now, now + 3, 0, null]);
        if (r.chance(0.9)) hook.detail = r.chance(0.9) ? detail : r.pick([null, {}]);
        entry.hook = r.chance(0.95) ? hook : r.pick([null, 'x']);
      } else if (r.chance(0.5)) entry.hook = null;
      if (r.chance(0.5)) entry.account = r.pick(['work', 'default', null, 5]);
      if (r.chance(0.5)) entry.account_context_revision = r.pick(['a'.repeat(64), 'A'.repeat(64), 'a'.repeat(63), null, 5, 'a'.repeat(65)]);
      if (r.chance(0.5)) entry.activity = r.pick([now - 100, now - 1, now, 0, null, 'x']);
      mesh.push(entry);
    }
    meshes.push({mesh, now, quiet: r.pick([30, 1, 600, 5.5])});
  }
  const input = {quiet, meshes};
  return {input, result: python(REPORTED_PROBE, input)};
}

// ---------------------------------------------------------------- sessions state

const SESSIONS_PROBE = `${PRELUDE}
server._session_notice = lambda raw: None
server._terminal_input_capabilities = lambda raw: []
server._account_fields = lambda s: {}
server.opens.snapshot = lambda m: {"opens": sorted(m or {})}
results = []
for scenario in INPUT["scenarios"]:
    clock(scenario["wall"], scenario["mono"])
    st = server.SessionsState()
    out = []
    for op in scenario["ops"]:
        clock(op.get("wall"), op.get("mono"))
        kind = op["op"]
        if kind == "publish":
            st.publish(json.loads(json.dumps(op["rows"])), json.loads(json.dumps(op["top"])))
            out.append(None)
        elif kind == "answer": out.append(st.answer(op["since"]))
        elif kind == "live":
            out.append(st.live(json.loads(json.dumps(op["rows"]))))
        elif kind == "members":
            org = {"sessions": {s["name"]: op["org"].get(s["name"], {"rank": None}) for s in op["raw"]}, "folders": op["folders"]}
            server.organize.view = lambda raw, a, org=org: org
            server.respawn.provisional = lambda: {}
            read = (op["raw"], op["listed"], None, 0, op["order"])
            asyncio.run(st.membership(read))
            out.append({"host": st.host, "read_done": st.read_done, "names": list(st.rows)})
        elif kind == "begin": st.reading[op["key"]] = op["mono"]; out.append(None)
        elif kind == "end": st.reading.pop(op["key"], None); out.append(None)
        elif kind == "extras":
            st.extras.update(op["extras"]); out.append(None)
        elif kind == "round_host":
            listed, identity = op["listed"], op["identity"]
            if listed:
                st.host = "restarted" if None not in (identity, st.identity) and identity != st.identity else "ok"
                st.identity = identity or st.identity
            out.append(st.host)
        elif kind == "round_publish":
            unconfirmed = {tuple(u) for u in op["unconfirmed"]}
            data = dict(op["top"])
            rows = [dict(row, ready=True, **({"wake_unconfirmed": True} if (row["name"], row["created"]) in unconfirmed else {}))
                    for row in json.loads(json.dumps(op["rows"]))]
            st.publish(st.live([*rows, *st.rows.values()]), data)
            out.append(None)
        elif kind == "silent": out.append(st.silent())
        elif kind == "wait":
            w = server.SessionsState()   # the closure of SessionsState.wait, on a state of its own
            w.started, w.finished = op["started"], op["finished"]
            w.read_done = op["read_done"]; w.host = op["host"]
            server.WAIT_COMPLETE = op["wait_complete"]
            ticket, start = w.started + 1, op["start"]
            def answered(seconds=op["seconds"]):
                waited = time.monotonic() - start
                if w.finished >= ticket or waited > seconds: return True
                return not server.WAIT_COMPLETE and (w.read_done >= start or w.host == "silent" and waited > server.HOST_SILENT_AFTER)
            out.append(answered())
    results.append(out)
print(json.dumps(results))
`;

function sessionsVector() {
  const r = rng(77);
  const names = ['s1', 's2', 's3', 's4'];
  const row = (name: string, created: number) => {
    const o: Record<string, unknown> = {id: name, name, kind: 'mesh', created, ready: r.chance(0.6), rank: r.chance(0.5) ? r.pick([0, 1, 2, 3.5, -1]) : null};
    if (r.chance(0.5)) o.cwd = r.pick(['/tmp', '/srv/é', '/x"y', 'é𝄞\n']);
    if (r.chance(0.3)) o.agent = {type: 'claude', status: r.pick(['busy', 'idle']), said: r.pick(['a', 'é', null])};
    if (r.chance(0.3)) o.attached = r.pick([0, 1, 2]);
    return o;
  };
  const top = () => {
    const t: Record<string, unknown> = {};
    if (r.chance(0.9)) t.external = r.chance(0.5) ? [] : [{id: 'e1', pid: r.pick([1, 2])}];
    if (r.chance(0.9)) t.folders = r.pick([[], ['f1'], ['é', 'b']]);
    if (r.chance(0.9)) t.management = r.pick([{state: 'pending'}, {state: 'ok', n: 1.5}]);
    if (r.chance(0.5)) t.now = r.pick([1, 2.5]);
    if (r.chance(0.5)) t.home = '/srv/user';
    if (r.chance(0.3)) t.restorable = [{a: 1e22, b: 1e-7, c: 0.1, d: -0.0, e: 123456789.123456789}];
    return t;
  };
  const scenarios: unknown[] = [];
  const created = new Map<string, number>();
  for (let s = 0; s < 80; s++) {
    let wall = 1700000000 + r.int(1000) + 0.123, mono = 100;
    const start = {wall, mono};
    const ops: any[] = [];
    const length = 10 + r.int(40);
    for (let i = 0; i < length; i++) {
      const step = r.pick([0, 1, 5, 100, 700]);
      wall += step; mono += step;
      const clocks = {wall, mono};
      const t = r.int(20);
      const pickRows = () => names.filter(() => r.chance(0.7)).map((n) => row(n, r.pick([1, 2, 3])));
      if (t < 5) ops.push({op: 'publish', rows: pickRows().concat(r.chance(0.1) ? [row('s1', 9)] : []), top: top(), ...clocks});
      else if (t < 11) ops.push({op: 'answer', since: r.chance(0.2) ? null : r.chance(0.1) ? r.pick([0, 5]) : Math.floor(start.wall * 1000) + r.pick([-1, 0, 0, 1, 1, 2, 3, 4, 6, 10, 100]), ...clocks});
      else if (t < 12) ops.push({op: 'live', rows: pickRows(), ...clocks});
      else if (t < 15) {
        const raw = names.filter(() => r.chance(0.7)).map((n, k) => ({name: n, created: r.pick([1, 2, 3]), pid: k, cwd: '/w', attached: r.pick([0, 1]), activity: 5}));
        const org: Record<string, unknown> = {};
        for (const n of names) org[n] = r.chance(0.5) ? {rank: r.pick([0, 1, null]), folder: r.pick(['f', null])} : {rank: null};
        ops.push({op: 'members', raw, listed: r.chance(0.85), order: mono - r.pick([0, 0, 0, 1, 50]), org, folders: r.pick([[], ['f']]), ...clocks});
      } else if (t < 16) ops.push({op: 'begin', key: r.pick(['request', 'round']), ...clocks});
      else if (t < 17) ops.push({op: 'end', key: r.pick(['request', 'round']), ...clocks});
      else if (t < 18) ops.push({op: 'extras', extras: r.pick([{update: {v: 1}}, {sessionRequests: [{id: 1}]}, {agentMailConsent: [{a: 'é'}]}, {update: null}]), ...clocks});
      else if (t < 19) ops.push(r.chance(0.5) ? {op: 'round_host', listed: r.chance(0.8), identity: r.pick([null, 'h1', 'h2']), ...clocks}
        : {op: 'round_publish', rows: pickRows(), top: top(), unconfirmed: r.chance(0.5) ? [['s1', 1], ['s2', 2]] : [], ...clocks});
      else ops.push(r.chance(0.5) ? {op: 'silent', ...clocks} : {op: 'wait', started: r.int(4), finished: r.int(5), read_done: r.pick([0, mono - 3, mono + 1]), host: r.pick(['ok', 'silent']), wait_complete: r.chance(0.3), start: mono - r.pick([0, 0.5, 2, 5]), seconds: r.pick([0, 2, 5]), ...clocks});
    }
    scenarios.push({...start, ops});
  }
  void created;
  const input = {scenarios};
  return {input, result: python(SESSIONS_PROBE, input)};
}

// ---------------------------------------------------------------- py_json

const DUMPS_PROBE = `
import json
res = []
for c in INPUT["cases"]:
    v = c["value"]
    res.append({"ascii": json.dumps(v), "plain": json.dumps(v, ensure_ascii=False), "sorted": json.dumps(v, sort_keys=True),
                "compact": json.dumps(v, separators=(",", ":"), ensure_ascii=False)})
print(json.dumps(res))
`;

function dumpsVector() {
  const cases = [null, true, 0, -1, 1.5, 1e21, 1e16, 1e15, 123456789012345678, 1e-5, 1e-4, 0.0001234, 1e-7, 0.1, 100.0, 5e-324, 1.7976931348623157e308,
    123456789.123456789, 2 ** 53, -0.0, 0.30000000000000004, 'é', '€', '𝄞', '\u007f', '\u0000\u001f"\\/', ' ', 'a\nb\tc\rd\bf\f',
    '\ufeffx', '\ufeff', 'a\ufeffb', '\ufeff\ufeffx', {'\ufeffk': '\ufeffv'},
    [], {}, [1, [2, {a: [3]}]], {b: 1, a: 2, é: 3, 'z': {y: 1, x: 2}}, {'': 1}, {a: 'é', 'é': 'a'}, ['x', 1.0, 2.50, 1e100]]
    .map((value) => ({value}));
  return {input: {cases}, result: python(DUMPS_PROBE, {cases})};
}

describe('session state differential vectors', () => {
  test('hook events equal server.py', () => check('hook-event.json', eventVector()));
  test('event state equals server.EventState', () => check('event-state.json', stateVector()));
  test('reported state equals server._apply_reported_state', () => check('reported-state.json', reportedVector()));
  test('sessions state equals server.SessionsState', () => check('sessions-state.json', sessionsVector()));
  test('py_json equals json.dumps', () => check('py-json.json', dumpsVector()));
});
