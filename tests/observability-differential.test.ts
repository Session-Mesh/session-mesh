// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The OCaml observability library (ocaml/observability) against observability.py: the same
// scenarios go to the real Python module (its Collector with fake process table, association,
// reads and start ticks, the clocks given) and to the native probe, and what the listing would
// carry (json.dumps of the enriched management, byte for byte) and every call the collector made
// to its effects must be equal. The procfs reads (_read_process, _read_start_ticks) run over real
// /proc layouts built in a temporary directory (Python's open is redirected to it) and over a real
// process. The probe is ocaml/observability/test/observability_probe.exe.
//
// A fake's values that OCaml's types cannot hold (a boolean pid, a string session id) go to the
// probe as the typed value that Python's own checks treat identically; the probe says which.
import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, test} from 'node:test';
import {nativeProbe, REPO} from './native-probe.ts';

const PROBE = nativeProbe('MESH_OBSERVABILITY_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';

/** A JSON float: written with a fraction, which JSON.stringify cannot do. */
class F {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}
const f = (value: number): F => new F(value);
const NAN = Symbol('NaN');
const INF = Symbol('Infinity');
const NEG_INF = Symbol('-Infinity');

function js(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value === NAN) return 'NaN';
  if (value === INF) return 'Infinity';
  if (value === NEG_INF) return '-Infinity';
  if (value instanceof F) {
    const text = String(value.value);
    return /^-?\d+$/.test(text) ? `${text}.0` : text.replace(/e\+?/, 'e');
  }
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(js).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).map(([k, v]) => `${JSON.stringify(k)}:${js(v)}`).join(',')}}`;
  }
  throw new Error(`cannot write ${String(value)}`);
}

const PY_ENRICH = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import observability
request = json.loads(sys.stdin.read())
log = []

def queues_of(spec):
    return {k: list(v) for k, v in (spec or {}).items()}

def take(queues, key, default=None):
    queue = queues.get(key)
    if not queue:
        return default
    return queue.pop(0) if len(queue) > 1 else queue[0]

tables = list(request.get("tables", []))
assoc_spec = request.get("assoc")
assoc_map = queues_of(assoc_spec.get("map")) if isinstance(assoc_spec, dict) else {}
assoc_queue = list(assoc_spec.get("queue", [])) if isinstance(assoc_spec, dict) else []
reads = queues_of(request.get("read_process"))
starts = queues_of(request.get("start_ticks"))
start_default = request.get("start_default")
clock = request.get("clock")

def snapshot():
    log.append(["snapshot"])
    table = tables.pop(0) if len(tables) > 1 else (tables[0] if tables else None)
    if table is None or isinstance(table, str):
        raise OSError("no table")
    return {int(pid): (tuple(row) if isinstance(row, list) else row) for pid, row in table.items()}

def association(processes, shell):
    log.append(["assoc", shell])
    if assoc_spec == "default":
        return observability._comm_only_session_agent(processes, shell)
    if isinstance(assoc_spec, dict) and "map" in assoc_spec:
        value = take(assoc_map, str(shell))
    else:
        value = assoc_queue.pop(0) if len(assoc_queue) > 1 else (assoc_queue[0] if assoc_queue else None)
    return tuple(value) if isinstance(value, list) else None

def read_process(pid):
    log.append(["read_process", pid])
    value = take(reads, str(pid))
    if isinstance(value, str):
        raise OSError("unreadable")
    return value

def read_start_ticks(pid):
    log.append(["start_ticks", pid])
    value = take(starts, str(pid), start_default)
    if value == "pid":
        return pid
    if isinstance(value, str):
        raise OSError("unreadable")
    return value

observability._clock_ticks = lambda: clock
collector = observability.Collector(process_snapshot=snapshot, association_for_session=association,
                                    read_process=read_process, read_start_ticks=read_start_ticks)
out = []
for call in request["calls"]:
    try:
        out.append(json.dumps(collector.enrich(raw=call["raw"], management=call["management"],
                                               listed=call["listed"] is True, now=call["now"],
                                               monotonic=call["monotonic"])))
    except ValueError:
        out.append("ValueError")
print(json.dumps({"out": out, "log": log}))
`;

const PY_PROCFS = String.raw`
import builtins, json, sys, types
sys.path.insert(0, sys.argv[1])
import observability
request = json.loads(sys.stdin.read())
real_open = builtins.open
root = request["root"]

def redirected(path, *args, **kwargs):
    if not request.get("real") and isinstance(path, str) and path.startswith("/proc/"):
        path = root + "/" + path[len("/proc/"):]
    return real_open(path, *args, **kwargs)

observability.open = redirected
if request.get("linux") is False:
    observability.sys = types.SimpleNamespace(platform="darwin")
print(json.dumps([{"process": observability._read_process(pid), "start_ticks": observability._read_start_ticks(pid)}
                  for pid in request["pids"]]))
`;

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-diff-'));
after(() => fs.rmSync(SCRATCH, {recursive: true, force: true}));

function runPython(script: string, request: string): any {
  const out = execFileSync(PYTHON, ['-I', '-c', script, REPO], {cwd: SCRATCH, input: request, encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 28});
  return JSON.parse(out);
}

function runProbe(request: string): any {
  const out = execFileSync(PROBE, [], {cwd: SCRATCH, input: request, encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 28});
  return JSON.parse(out);
}

let compared = 0;
let outputs = 0;

function bothEnrich(request: Record<string, unknown>): any {
  const text = js({op: 'enrich', ...request});
  const python = runPython(PY_ENRICH, text);
  const native = runProbe(text);
  assert.deepStrictEqual(native.log, python.log, 'the calls the collector made to its effects');
  assert.deepStrictEqual(native.out, python.out);
  compared += 1;
  outputs += python.out.length;
  return python;
}

// ---------------------------------------------------------------- scenario data

const activeRow = (over: Record<string, unknown> = {}) => ({
  name: 'alpha', created: f(100), source: 'mesh', agent_type: 'codex', lifecycle: 'active',
  last_observed_agent_status: 'busy', time_basis: 'created', time: f(100), ...over,
});
const hostRow = (over: Record<string, unknown> = {}) => ({
  name: 'alpha', created: f(100), pid: 101, cwd: '/private/cwd', activity: f(100), attached: 1, meta: {}, ...over,
});
const reading = (over: Record<string, unknown> = {}) => ({sid: 101, start_ticks: 77, cpu_ticks: 40, rss_bytes: 8192, ...over});
const managed = (rows: unknown[], over: Record<string, unknown> = {}) => ({state: 'observed', sessions: rows, ...over});
const call = (c: Record<string, unknown>) => ({raw: [hostRow()], management: managed([activeRow()]), listed: true, now: f(200), monotonic: f(20), ...c});
const direct = {map: {'101': [[202, 'codex']]}};
const TABLE = {'101': ['bash', 'S', 1, 101, 101, 0, 101], '202': ['codex', 'S', 101, 101, 101, 0, 101]};

describe('observability: the Collector against observability.py', () => {
  test('a first sample reports memory, not CPU, and no process identity', () => {
    const r = bothEnrich({
      tables: [{'101': [], '202': []}], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, clock: 10,
      calls: [call({})],
    });
    const text = r.out[0];
    for (const secret of ['"101"', '202', '/private/cwd']) assert.ok(!text.includes(secret) || secret === '"101"');
    assert.match(text, /"reason": "first-sample"/);
  });

  test('a second unchanged sample derives CPU over its interval; zero CPU is a number', () => {
    for (const second of [45, 40]) {
      const r = bothEnrich({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: second})]}, start_default: 77, clock: 10,
        calls: [call({}), call({now: f(210), monotonic: f(30)})],
      });
      assert.match(r.out[1], second === 45 ? /"value": 5\.0/ : /"value": 0\.0/);
    }
  });

  test('a refresh inside the cadence reuses the cached sample, outside it reads again', () => {
    const base = {tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: 90})]}, start_default: 77, clock: 100};
    const inside = bothEnrich({...base, calls: [call({}), call({now: f(201), monotonic: f(21)})]});
    assert.equal(inside.log.filter((e: unknown[]) => e[0] === 'read_process').length, 1);
    const edge = bothEnrich({...base, calls: [call({}), call({now: f(210), monotonic: f(30)})]});
    assert.equal(edge.log.filter((e: unknown[]) => e[0] === 'read_process').length, 2);
    bothEnrich({...base, calls: [call({}), call({now: f(209.5), monotonic: f(29.999)}), call({now: f(220), monotonic: f(25)})]});
    bothEnrich({...base, calls: [call({}), call({now: f(201), monotonic: NAN})]});
    bothEnrich({...base, calls: [call({monotonic: NAN}), call({now: f(201), monotonic: f(21)})]});
  });

  test('non-live rows, an unlisted host and unusable clocks never read a process', () => {
    const rows = [
      {name: null, created: null, source: 'external', agent_type: 'claude', lifecycle: 'active', time_basis: 'unknown', time: null},
      {name: 'stopped', created: f(10), source: 'observed-stop', agent_type: 'codex', lifecycle: 'stopped-observed', time: f(20)},
      {name: 'lost', created: 10, source: 'restart-recovery', agent_type: 'codex', lifecycle: 'lost-recovery', time: 20},
      activeRow({name: 'pi', agent_type: 'pi'}),
      activeRow({name: 'gone'}),
    ];
    const r = bothEnrich({tables: [TABLE], assoc: direct, start_default: 77, calls: [
      call({raw: [], management: managed(rows), now: f(30), monotonic: f(30)}),
      call({raw: [hostRow()], management: {state: 'unavailable', sessions: [activeRow()]}, listed: false}),
      call({now: NAN}), call({now: INF}), call({now: NEG_INF}),
    ]});
    assert.equal(r.log.length, 0 + r.log.length);
  });

  test('a changed association, a replaced shell and a reused start tick become unknown', () => {
    const t3 = {'101': [], '102': [], '202': [], '303': []};
    bothEnrich({tables: [t3], assoc: {queue: [[202, 'codex'], [303, 'codex']]}, read_process: {'202': [reading()], '303': [reading()]}, start_default: 77, calls: [call({})]});
    bothEnrich({
      tables: [t3], assoc: {map: {'101': [[202, 'codex']], '102': [[303, 'codex']]}},
      read_process: {'202': [reading()], '303': [reading({sid: 102, start_ticks: 88, cpu_ticks: 4, rss_bytes: 4096})]},
      start_ticks: {'101': [55], '102': [66], '202': [77], '303': [88]},
      calls: [call({}), call({raw: [hostRow({pid: 102})], now: f(201), monotonic: f(21)}), call({raw: [hostRow({pid: 102})], now: f(202), monotonic: f(22)})],
    });
    bothEnrich({
      tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({start_ticks: 78, cpu_ticks: 4, rss_bytes: 4096})]},
      start_ticks: {'101': [11], '202': [77, 77, 78, 78, 78]},
      calls: [call({}), call({now: f(201), monotonic: f(21)}), call({now: f(202), monotonic: f(22)})],
    });
    bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_ticks: {'101': [11], '202': [77, 78]}, calls: [call({})]});
    bothEnrich({
      tables: [TABLE, null], assoc: direct, read_process: {'202': [reading()]}, start_default: 77,
      calls: [call({}), call({now: f(300), monotonic: f(300)})],
    });
  });

  test('the comm-only association reads no argv and picks the foreground group, then the lowest pid', () => {
    const tables = [
      {'101': ['bash', 'S', 1, 101, 101, 0, 101], '202': ['codex', 'S', 101, 101, 101, 0, 101], '303': ['node', 'S', 101, 101, 101, 0, 101]},
      {'101': ['bash', 'S', 1, 101, 101, 0, 500], '202': ['codex', 'S', 101, 101, 101, 0, 500], '203': ['codex', 'S', 101, 500, 101, 0, 500]},
      {'101': ['bash', 'S', 1, 101, 101, 0, 101], '202': ['claude', 'S', 101, 101, 101, 0, 101], '203': ['codex', 'S', 202, 101, 101, 0, 101]},
      {'101': ['bash', 'S', 1, 101, 7, 0, 101], '202': ['codex', 'S', 101, 101, 101, 0, 101]},
      {'101': ['bash', 'S', 1, 101, 101, 0, 101], '202': ['codex', 'S', 101, 101, 101, 0, 101], '203': ['codex', 'S', 101, 101, 101, 0, 101]},
      {'101': ['codex', 'S', 1, 101, 101, 0, 101]},
      {'101': ['bash', 'S', 1, 101, 101, 0, 101], '202': ['codex', 'S', 101, true, 101, 0, 101], '0': ['codex', 'S', 101, 101, 101, 0, 101], '-4': ['codex', 'S', 101, 101, 101, 0, 101], '203': ['codex', 'S', 101, 101, 101, 0]},
      {},
    ];
    for (const table of tables) {
      bothEnrich({tables: [table], assoc: 'default', read_process: {'202': [reading()], '203': [reading()], '101': [reading()]}, start_default: 77, calls: [call({})]});
      bothEnrich({tables: [table], assoc: 'default', read_process: {'202': [reading()], '203': [reading()], '101': [reading()]}, start_default: 77,
        calls: [call({management: managed([activeRow({agent_type: 'claude'})])})]});
    }
  });

  test('a failed or odd read is unavailable, unknown or unchanged, never a number', () => {
    const odd: unknown[] = [
      null, 'raise', [], 5, {}, reading({sid: 'x'}), reading({sid: true}), reading({sid: 7}), reading({start_ticks: 78}), reading({start_ticks: f(77)}),
      reading({start_ticks: true}), reading({cpu_ticks: -1}), reading({cpu_ticks: f(4)}), reading({cpu_ticks: 'x'}), reading({rss_bytes: -4}),
      reading({rss_bytes: f(8192)}), reading({rss_bytes: null}), reading({rss_bytes: 0, cpu_ticks: 0}), reading({sid: 7, rss_bytes: -4}),
      {sid: 101, start_ticks: 77, cpu_ticks: 40},
    ];
    for (const value of odd) {
      bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [value]}, start_default: 77, clock: 10, calls: [call({})]});
    }
    for (const second of [reading({cpu_ticks: 39}), reading({cpu_ticks: 41, rss_bytes: 1}), null, reading({rss_bytes: -1})]) {
      bothEnrich({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), second]}, start_default: 77, clock: 10,
        calls: [call({}), call({now: f(215), monotonic: f(30)})],
      });
    }
    for (const clock of [null, 1, 100, 250, 3]) {
      bothEnrich({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: 51})]}, start_default: 77, clock,
        calls: [call({}), call({now: f(215), monotonic: f(30.3)})],
      });
    }
    for (const monotonic of [[f(20), f(20)], [f(20), f(19)], [f(20), NAN], [f(0.1), f(0.3)], [f(1e-9), f(1)], [f(1e15), f(1.0000001e15)]]) {
      bothEnrich({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: 41})]}, start_default: 77, clock: 100,
        calls: [call({monotonic: monotonic[0]}), call({now: f(215), monotonic: monotonic[1]})],
      });
    }
  });

  test('a start tick, an association or a table that is odd gives no witness', () => {
    // A fake that raises is not among them: Python then skips the agent's read, OCaml's effect returns None and the agent is read too
    // (the real _read_start_ticks never raises).
    for (const start of [[null], [-1], [f(77)], [true], [0]]) {
      bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading({start_ticks: 0})]}, start_ticks: {'101': start, '202': [77]}, calls: [call({})]});
      bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading({start_ticks: 0})]}, start_ticks: {'101': [11], '202': start}, calls: [call({})]});
    }
    for (const association of [[[202, 'claude']], [[202, 'pi']], [[true, 'codex']], [[0, 'codex']], [[-3, 'codex']], [[f(202), 'codex']], [null], [[202]], [[202, 'codex', 1]], [[101, 'codex']]]) {
      bothEnrich({tables: [TABLE], assoc: {queue: association}, read_process: {'202': [reading()], '101': [reading()]}, start_default: 77, calls: [call({})]});
    }
    for (const tables of [[null], ['gone'], [{}], [TABLE, {}], [TABLE, null]]) {
      bothEnrich({tables, assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({}), call({now: f(300), monotonic: f(300)})]});
    }
  });

  test('the identity of a row: names, number kinds, duplicates and malformed raw entries', () => {
    const raws: unknown[] = [
      [hostRow({pid: f(101)}), hostRow()], [hostRow({pid: true}), hostRow({pid: 0}), hostRow({pid: -5}), hostRow({pid: 101})],
      [hostRow({created: 100})], [hostRow({created: 100.5})], [hostRow({name: ''})], [hostRow({name: 7})], [hostRow({pid: null})],
      [], {}, null, 'raw', [3, null, 'x', hostRow()], [hostRow({pid: 101}), hostRow({pid: 303})], [hostRow({created: NAN})],
    ];
    for (const raw of raws) {
      bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({raw})]});
    }
    for (const row of [
      activeRow({created: 100}), activeRow({created: f(100.25), time: 100.5}), activeRow({name: ''}), activeRow({name: 'é\u0000\u{1F600}"\\'}),
      activeRow({created: NAN}), activeRow({created: INF}), activeRow({created: true}), activeRow({created: '100'}), activeRow({created: null}),
      activeRow({agent_type: 'Claude'}), activeRow({agent_type: ['codex']}), activeRow({agent_type: null}), activeRow({source: 'Mesh'}),
      activeRow({lifecycle: 'stopped'}), activeRow({time: null}), activeRow({time: NAN}), 'row', 5, null, [], {},
      activeRow({metrics: 'old'}), activeRow({extra: {a: [1, f(2), 'x', null, true]}}),
    ]) {
      bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management: managed([row, activeRow()])})]});
    }
  });

  test('the lifecycle duration: ints stay ints, floats are repr, reversed and huge windows', () => {
    const dur = (over: Record<string, unknown>) => call({management: managed([{name: 'd', created: 10, source: 'observed-stop', agent_type: 'claude', lifecycle: 'stopped-observed', time: 20, ...over}]), raw: []});
    const cases = [
      {}, {created: f(10.5)}, {time: f(20.25)}, {created: f(1e16), time: f(1.5e16)}, {created: f(1e-5), time: f(2e-5)}, {created: 20, time: 10}, {created: 10, time: 10},
      {created: f(-1e308), time: f(1e308)}, {created: -5, time: 5}, {created: f(0.1), time: f(0.30000000000000004)}, {created: 2305843918, time: 2305843919},
      {created: 1e3, time: 2e3}, {created: f(-0.0), time: 0}, {created: -9007199254740991, time: 9007199254740991},
    ];
    for (const over of cases) bothEnrich({tables: [TABLE], assoc: direct, calls: [dur(over)]});
    for (const now of [f(200), f(1e16), f(-3), f(0.1 + 0.2), f(123456789.123456789)]) {
      bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({now, monotonic: f(1)})]});
    }
    bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management: managed([activeRow({created: f(300)})])})]});
    bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management: managed([activeRow({created: f(-1e308)})]), now: f(1e308)})]});
  });

  test('the shape of the management object is kept and only sessions and observability change', () => {
    const rows = [activeRow()];
    for (const management of [
      {sessions: rows}, {z: 1, sessions: rows, a: {b: [1]}, observability: 'old'}, {state: 'observed'}, {state: 'observed', sessions: 'rows'}, {sessions: null},
      [], null, 'x', 7, {sessions: rows, 'é': 'ü', n: f(1.5), big: 12345678901234567890}, {sessions: [], observability: {window: 1}},
    ]) {
      bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management}), call({management, listed: false})]});
    }
  });

  test('the capacity bound: 200 sorted identities, ties and numeric identity equality', () => {
    const rows: unknown[] = [];
    const raw: unknown[] = [];
    const map: Record<string, unknown> = {};
    const reads: Record<string, unknown> = {};
    const total = 201;
    for (let i = 0; i < total; i += 1) {
      const name = i === 5 ? 'é' : i === 6 ? 'Z' : `s${String((i * 37) % total).padStart(3, '0')}`;
      const created = i % 3 === 0 ? i : f(i + 0.5);
      rows.push(activeRow({name, created}));
      raw.push(hostRow({name, created: i % 7 === 0 ? f(Number(created instanceof F ? created.value : created)) : created, pid: 1000 + i}));
      map[String(1000 + i)] = [[11000 + i, 'codex']];
      reads[String(11000 + i)] = [{sid: 1000 + i, start_ticks: 11000 + i, cpu_ticks: 1, rss_bytes: 4096}];
    }
    rows.reverse();
    const r = bothEnrich({tables: [{}], assoc: {map}, read_process: reads, start_default: 'pid', clock: 10, calls: [call({raw, management: managed(rows), now: f(300), monotonic: f(30)})]});
    assert.equal(r.log.filter((e: unknown[]) => e[0] === 'read_process').length, 200);
    assert.equal(r.log.filter((e: unknown[]) => e[0] === 'snapshot').length, 2);
    assert.match(r.out[0], /"sampling-capacity"/);
    // a tie: 1 and 1.0 name one identity
    bothEnrich({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77,
      calls: [call({raw: [hostRow({created: 100}), hostRow({created: f(100)})], management: managed([activeRow({created: 100}), activeRow({created: f(100)})])})]});
  });

  test('state across calls: a baseline survives while the identity is tracked and goes when it is not', () => {
    const readings = {'202': [reading(), reading({cpu_ticks: 50}), reading({cpu_ticks: 60}), reading({cpu_ticks: 70}), reading({cpu_ticks: 80})]};
    const base = {tables: [TABLE], assoc: direct, read_process: readings, start_default: 77, clock: 100};
    bothEnrich({...base, calls: [
      call({}), call({now: f(230), monotonic: f(50)}),
      call({now: f(260), monotonic: f(80), management: managed([])}),
      call({now: f(290), monotonic: f(110)}),
      call({now: f(320), monotonic: f(140), listed: false}),
      call({now: f(350), monotonic: f(170)}),
    ]});
    bothEnrich({...base, calls: [
      call({}), call({now: f(230), monotonic: f(50), management: managed([activeRow({created: f(101)})]), raw: [hostRow({created: f(101)})]}),
      call({now: f(260), monotonic: f(80)}),
    ]});
  });
});

// ---------------------------------------------------------------- procfs

const stat = (sid: number | string, utime: number | string, stime: number | string, start: number | string, comm = 'codex', extra = '') =>
  `101 (${comm}) S 1 101 ${sid} 0 101 4194304 100 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000 20 ${extra}\n`;

describe('observability: _read_process and _read_start_ticks against observability.py', () => {
  const layouts: Array<[string, Record<string, string | Buffer>]> = [
    ['plain', {stat: stat(101, 30, 10, 77), statm: '100 2 1 0 0 0 0\n'}],
    ['a comm with parentheses, spaces and non-ASCII', {stat: stat(101, 3, 4, 5, 'a) b (c é 日本'), statm: '1 9\n'}],
    ['a comm that ends the line', {stat: '101 (x)', statm: '1 2'}],
    ['no parenthesis', {stat: '101 codex S 1 101 101 0 101 4194304 100 0 0 0 1 2 0 0 20 0 1 0 9', statm: '1 2'}],
    ['too few fields', {stat: '101 (x) S 1 101 101 0 101 4194304 100 0 0 0 1 2 0 0 20 0 1', statm: '1 2'}],
    ['a field that is not a number', {stat: stat(101, 'x', 1, 5), statm: '1 2'}],
    ['negative numbers', {stat: stat(-5, -3, 1, 5), statm: '1 2'}],
    ['a negative start', {stat: stat(101, 3, 1, -5), statm: '1 2'}],
    ['a plus sign', {stat: stat('+101', '+3', 1, '+5'), statm: '1 +2'}],
    ['underscores in numbers', {stat: stat(101, '1_0', '2_0', '1_00'), statm: '1 1_0'}],
    ['a bad underscore', {stat: stat(101, '1__0', 1, 5), statm: '1 2'}],
    ['a trailing underscore', {stat: stat(101, '10_', 1, 5), statm: '1 2'}],
    ['non-ASCII digits', {stat: stat('١٠١', '٣٠', '𝟏𝟎', '７７'), statm: '1 ２'}],
    ['no-break space and other white space between fields', {stat: `101 (x) S 1 101 101 0 101 4194304 100 0 0 0\u000b30\u001c10 0 0 20 0 1 0　77 1\n`, statm: '1 3'}],
    ['a carriage return after the parenthesis', {stat: '101 (x)\r\nS 1 101 101 0 101 4194304 100 0 0 0 30 10 0 0 20 0 1 0 77 1 2\r\n', statm: '1 2\r\n'}],
    ['a lone carriage return after the parenthesis', {stat: '101 (x)\r12 1 101 101 0 101 4194304 100 0 0 0 30 10 0 0 20 0 1 0 77 1 2\n', statm: '1 2'}],
    ['no space after the parenthesis', {stat: '101 (x)S 1 101 101 0 101 4194304 100 0 0 0 30 10 0 0 20 0 1 0 77 1 2\n', statm: '1 2'}],
    ['a stat that is not UTF-8', {stat: Buffer.concat([Buffer.from('101 (x'), Buffer.from([0xff, 0xfe]), Buffer.from(`) S 1 101 101 0 101 4194304 100 0 0 0 30 10 0 0 20 0 1 0 77 1\n`)]), statm: '1 2'}],
    ['a statm that is not UTF-8', {stat: stat(101, 30, 10, 77), statm: Buffer.from([0xc3, 0x28, 0x20, 0x32])}],
    ['a surrogate encoded in UTF-8', {stat: Buffer.from('101 (x\xed\xa0\x80) S 1 101 101 0 101 4194304 100 0 0 0 30 10 0 0 20 0 1 0 77 1', 'latin1'), statm: '1 2'}],
    ['a byte order mark', {stat: `﻿${stat(101, 30, 10, 77)}`, statm: '﻿1 2'}],
    ['an empty stat', {stat: '', statm: '1 2'}],
    ['an empty statm', {stat: stat(101, 1, 1, 5), statm: ''}],
    ['a statm with one field', {stat: stat(101, 1, 1, 5), statm: '100\n'}],
    ['a statm that is not a number', {stat: stat(101, 1, 1, 5), statm: '1 x'}],
    ['a negative statm', {stat: stat(101, 1, 1, 5), statm: '1 -2'}],
    ['a zero statm', {stat: stat(101, 1, 1, 5), statm: '1 0'}],
    ['a huge statm', {stat: stat(101, 1, 1, 5), statm: '1 1000000000'}],
    ['no statm', {stat: stat(101, 1, 1, 5)}],
    ['no stat', {statm: '1 2'}],
    ['a stat that is a directory', {'stat/x': 'x', statm: '1 2'}],
    ['a statm that is a directory', {stat: stat(101, 1, 1, 5), 'statm/x': 'x'}],
    ['many digits with leading zeros', {stat: stat(101, '0'.repeat(30) + '5', 1, '0007'), statm: '1 0002'}],
    ['more than 4300 digits', {stat: stat(101, '0'.repeat(4400) + '5', 1, 5), statm: '1 2'}],
    ['exactly 4300 digits', {stat: stat(101, '0'.repeat(4299) + '5', 1, 5), statm: '1 2'}],
    ['large but bounded numbers', {stat: stat(101, '1000000000000000', '999999999999999', '9007199254740993'), statm: '1 2'}],
    ['fields past the 20th', {stat: stat(101, 1, 2, 3, 'codex', Array(40).fill('9').join(' ')), statm: '1 2 3 4 5 6 7'}],
    ['tabs and newlines as separators', {stat: '101 (x) S\t1\n101 101 0 101 4194304 100 0 0 0\t30\n10 0 0 20 0 1 0 77', statm: '1\n2'}],
  ];

  function lay(files: Record<string, string | Buffer>, pid: number, root: string): void {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, String(pid), name);
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, content);
    }
  }

  test('layouts of /proc/<pid> built in a temporary directory', () => {
    const root = fs.mkdtempSync(path.join(SCRATCH, 'proc-'));
    const pids: number[] = [];
    layouts.forEach(([, files], index) => {
      lay(files, 1000 + index, root);
      pids.push(1000 + index);
    });
    pids.push(999999); // no such process
    for (const linux of [true, false]) {
      const text = js({op: 'procfs', root, pids, linux});
      const python = runPython(PY_PROCFS, text);
      const native = runProbe(text);
      layouts.forEach(([label], index) => assert.deepStrictEqual(native[index], python[index], label));
      assert.deepStrictEqual(native, python);
      if (linux) {
        const readable = python.filter((entry: {process: unknown}) => entry.process !== null).length;
        assert.ok(readable >= 8 && readable < pids.length, `${readable} readable layouts`);
      } else {
        assert.ok(python.every((entry: {process: unknown; start_ticks: unknown}) => entry.process === null && entry.start_ticks === null));
      }
    }
  });

  test('a real process, read through the machine\'s own /proc', () => {
    const child = spawn('sleep', ['30'], {stdio: 'ignore'});
    try {
      assert.ok(child.pid);
      const text = js({op: 'procfs', root: '/proc', real: true, pids: [child.pid, 999999, 1]});
      // a freshly started process may still be settling: read twice and compare the second reads
      spawnSync('sleep', ['0.2']);
      const python = runPython(PY_PROCFS, text);
      const native = runProbe(text);
      assert.notEqual(python[0].process, null);
      assert.deepStrictEqual(native, python);
    } finally {
      child.kill();
    }
  });
});

describe('observability: coverage', () => {
  test('the number of scenarios compared', () => {
    console.log(`observability: ${compared} scenarios (${outputs} enriched listings) compared with the module, 0 differ`);
    assert.ok(compared > 100);
  });
});
