// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Recorded vectors of observability.py for the OCaml collector Listing_observability (ocaml/front_listing). The
// scenarios below (a Collector with a scripted process table, association, process reads and start ticks, the clocks
// given) and the /proc/<pid> layouts (the procfs reads) are the inputs; observability.py's answers are recorded once in
// ocaml/front_listing/test/vectors/observability.json, which `dune runtest ocaml/front_listing` replays through the
// OCaml code: the json.dumps of every enriched listing, the ordered calls the collector made to its effects, and what
// _read_process and _read_start_ticks return for each layout.
//
// By default this test needs no Python: it checks that the committed inputs are the ones written here. With
// MESH_WRITE_VECTORS=1 it runs observability.py with `python3 -I` (MESH_PYTHON) from a scratch directory and rewrites
// the file. The page size is pinned to 4096 for the recording, and the OCaml replay passes the same value.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const FILE = path.join(REPO, 'ocaml', 'front_listing', 'test', 'vectors', 'observability.json');
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const PYTHON = process.env.MESH_PYTHON || 'python3';
const PAGE_SIZE = 4096;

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

// Each request is run on a fresh Collector whose effects are scripted by data: a queue per key, consumed one entry
// per call, the last entry repeating; every call of an effect is logged.
const PY_ENRICH = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import observability

def run(request):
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
    return {"out": out, "log": log}

print(json.dumps([json.dumps(run(json.loads(text)), separators=(",", ":")) for text in json.loads(sys.stdin.read())]))
`;

// /proc/<pid>/<file> is <root>/<pid>/<file>; os.sysconf("SC_PAGE_SIZE") is pinned.
const PY_PROCFS = String.raw`
import builtins, json, os, sys
sys.path.insert(0, sys.argv[1])
import observability
request = json.loads(sys.stdin.read())
real_open = builtins.open
real_sysconf = os.sysconf
root = request["root"]

def redirected(path, *args, **kwargs):
    if isinstance(path, str) and path.startswith("/proc/"):
        path = root + "/" + path[len("/proc/"):]
    return real_open(path, *args, **kwargs)

observability.open = redirected
observability.sys.platform = "linux"
os.sysconf = lambda name: request["page_size"] if name == "SC_PAGE_SIZE" else real_sysconf(name)
print(json.dumps([json.dumps({"process": observability._read_process(pid), "start_ticks": observability._read_start_ticks(pid)},
                             separators=(",", ":"))
                  for pid in request["pids"]]))
`;

function runPython(script: string, input: string, cwd: string): any {
  const out = execFileSync(PYTHON, ['-I', '-c', script, REPO], {
    cwd, input, encoding: 'utf8', timeout: 300000, maxBuffer: 1 << 30,
    env: {PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, MESH_CONF_DIR: cwd},
  });
  return JSON.parse(out);
}

// ---------------------------------------------------------------- the enrich scenarios

type Scenario = {label: string; request: string};
const scenarios: Scenario[] = [];
let groupName = '';
let groupIndex = 0;

function group(name: string, body: () => void): void {
  groupName = name;
  groupIndex = 0;
  body();
}

function add(request: Record<string, unknown>): void {
  scenarios.push({label: `${groupName} #${groupIndex}`, request: js(request)});
  groupIndex += 1;
}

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

function enrichScenarios(): void {
  group('a first sample reports memory, not CPU, and no process identity', () => {
    add({
      tables: [{'101': [], '202': []}], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, clock: 10,
      calls: [call({})],
    });
  });

  group('a second unchanged sample derives CPU over its interval; zero CPU is a number', () => {
    for (const second of [45, 40]) {
      add({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: second})]}, start_default: 77, clock: 10,
        calls: [call({}), call({now: f(210), monotonic: f(30)})],
      });
    }
  });

  group('a refresh inside the cadence reuses the cached sample, outside it reads again', () => {
    const base = {tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: 90})]}, start_default: 77, clock: 100};
    add({...base, calls: [call({}), call({now: f(201), monotonic: f(21)})]});
    add({...base, calls: [call({}), call({now: f(210), monotonic: f(30)})]});
    add({...base, calls: [call({}), call({now: f(209.5), monotonic: f(29.999)}), call({now: f(220), monotonic: f(25)})]});
    add({...base, calls: [call({}), call({now: f(201), monotonic: NAN})]});
    add({...base, calls: [call({monotonic: NAN}), call({now: f(201), monotonic: f(21)})]});
  });

  group('non-live rows, an unlisted host and unusable clocks never read a process', () => {
    const rows = [
      {name: null, created: null, source: 'external', agent_type: 'claude', lifecycle: 'active', time_basis: 'unknown', time: null},
      {name: 'stopped', created: f(10), source: 'observed-stop', agent_type: 'codex', lifecycle: 'stopped-observed', time: f(20)},
      {name: 'lost', created: 10, source: 'restart-recovery', agent_type: 'codex', lifecycle: 'lost-recovery', time: 20},
      activeRow({name: 'pi', agent_type: 'pi'}),
      activeRow({name: 'gone'}),
    ];
    add({tables: [TABLE], assoc: direct, start_default: 77, calls: [
      call({raw: [], management: managed(rows), now: f(30), monotonic: f(30)}),
      call({raw: [hostRow()], management: {state: 'unavailable', sessions: [activeRow()]}, listed: false}),
      call({now: NAN}), call({now: INF}), call({now: NEG_INF}),
    ]});
  });

  group('a changed association, a replaced shell and a reused start tick become unknown', () => {
    const t3 = {'101': [], '102': [], '202': [], '303': []};
    add({tables: [t3], assoc: {queue: [[202, 'codex'], [303, 'codex']]}, read_process: {'202': [reading()], '303': [reading()]}, start_default: 77, calls: [call({})]});
    add({
      tables: [t3], assoc: {map: {'101': [[202, 'codex']], '102': [[303, 'codex']]}},
      read_process: {'202': [reading()], '303': [reading({sid: 102, start_ticks: 88, cpu_ticks: 4, rss_bytes: 4096})]},
      start_ticks: {'101': [55], '102': [66], '202': [77], '303': [88]},
      calls: [call({}), call({raw: [hostRow({pid: 102})], now: f(201), monotonic: f(21)}), call({raw: [hostRow({pid: 102})], now: f(202), monotonic: f(22)})],
    });
    add({
      tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({start_ticks: 78, cpu_ticks: 4, rss_bytes: 4096})]},
      start_ticks: {'101': [11], '202': [77, 77, 78, 78, 78]},
      calls: [call({}), call({now: f(201), monotonic: f(21)}), call({now: f(202), monotonic: f(22)})],
    });
    add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_ticks: {'101': [11], '202': [77, 78]}, calls: [call({})]});
    add({
      tables: [TABLE, null], assoc: direct, read_process: {'202': [reading()]}, start_default: 77,
      calls: [call({}), call({now: f(300), monotonic: f(300)})],
    });
  });

  group('the comm-only association reads no argv and picks the foreground group, then the lowest pid', () => {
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
      add({tables: [table], assoc: 'default', read_process: {'202': [reading()], '203': [reading()], '101': [reading()]}, start_default: 77, calls: [call({})]});
      add({tables: [table], assoc: 'default', read_process: {'202': [reading()], '203': [reading()], '101': [reading()]}, start_default: 77,
        calls: [call({management: managed([activeRow({agent_type: 'claude'})])})]});
    }
  });

  group('a failed or odd read is unavailable, unknown or unchanged, never a number', () => {
    const odd: unknown[] = [
      null, 'raise', [], 5, {}, reading({sid: 'x'}), reading({sid: true}), reading({sid: 7}), reading({start_ticks: 78}), reading({start_ticks: f(77)}),
      reading({start_ticks: true}), reading({cpu_ticks: -1}), reading({cpu_ticks: f(4)}), reading({cpu_ticks: 'x'}), reading({rss_bytes: -4}),
      reading({rss_bytes: f(8192)}), reading({rss_bytes: null}), reading({rss_bytes: 0, cpu_ticks: 0}), reading({sid: 7, rss_bytes: -4}),
      {sid: 101, start_ticks: 77, cpu_ticks: 40},
    ];
    for (const value of odd) {
      add({tables: [TABLE], assoc: direct, read_process: {'202': [value]}, start_default: 77, clock: 10, calls: [call({})]});
    }
    for (const second of [reading({cpu_ticks: 39}), reading({cpu_ticks: 41, rss_bytes: 1}), null, reading({rss_bytes: -1})]) {
      add({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), second]}, start_default: 77, clock: 10,
        calls: [call({}), call({now: f(215), monotonic: f(30)})],
      });
    }
    for (const clock of [null, 1, 100, 250, 3]) {
      add({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: 51})]}, start_default: 77, clock,
        calls: [call({}), call({now: f(215), monotonic: f(30.3)})],
      });
    }
    for (const monotonic of [[f(20), f(20)], [f(20), f(19)], [f(20), NAN], [f(0.1), f(0.3)], [f(1e-9), f(1)], [f(1e15), f(1.0000001e15)]]) {
      add({
        tables: [TABLE], assoc: direct, read_process: {'202': [reading(), reading({cpu_ticks: 41})]}, start_default: 77, clock: 100,
        calls: [call({monotonic: monotonic[0]}), call({now: f(215), monotonic: monotonic[1]})],
      });
    }
  });

  group('a start tick, an association or a table that is odd gives no witness', () => {
    // A fake that raises is not among them: Python then skips the agent's read, OCaml's effect returns None and the agent is read too
    // (the real _read_start_ticks never raises).
    for (const start of [[null], [-1], [f(77)], [true], [0]]) {
      add({tables: [TABLE], assoc: direct, read_process: {'202': [reading({start_ticks: 0})]}, start_ticks: {'101': start, '202': [77]}, calls: [call({})]});
      add({tables: [TABLE], assoc: direct, read_process: {'202': [reading({start_ticks: 0})]}, start_ticks: {'101': [11], '202': start}, calls: [call({})]});
    }
    for (const association of [[[202, 'claude']], [[202, 'pi']], [[true, 'codex']], [[0, 'codex']], [[-3, 'codex']], [[f(202), 'codex']], [null], [[202]], [[202, 'codex', 1]], [[101, 'codex']]]) {
      add({tables: [TABLE], assoc: {queue: association}, read_process: {'202': [reading()], '101': [reading()]}, start_default: 77, calls: [call({})]});
    }
    for (const tables of [[null], ['gone'], [{}], [TABLE, {}], [TABLE, null]]) {
      add({tables, assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({}), call({now: f(300), monotonic: f(300)})]});
    }
  });

  group('the identity of a row: names, number kinds, duplicates and malformed raw entries', () => {
    const raws: unknown[] = [
      [hostRow({pid: f(101)}), hostRow()], [hostRow({pid: true}), hostRow({pid: 0}), hostRow({pid: -5}), hostRow({pid: 101})],
      [hostRow({created: 100})], [hostRow({created: 100.5})], [hostRow({name: ''})], [hostRow({name: 7})], [hostRow({pid: null})],
      [], {}, null, 'raw', [3, null, 'x', hostRow()], [hostRow({pid: 101}), hostRow({pid: 303})], [hostRow({created: NAN})],
    ];
    for (const raw of raws) {
      add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({raw})]});
    }
    for (const row of [
      activeRow({created: 100}), activeRow({created: f(100.25), time: 100.5}), activeRow({name: ''}), activeRow({name: 'é\u0000\u{1F600}"\\'}),
      activeRow({created: NAN}), activeRow({created: INF}), activeRow({created: true}), activeRow({created: '100'}), activeRow({created: null}),
      activeRow({agent_type: 'Claude'}), activeRow({agent_type: ['codex']}), activeRow({agent_type: null}), activeRow({source: 'Mesh'}),
      activeRow({lifecycle: 'stopped'}), activeRow({time: null}), activeRow({time: NAN}), 'row', 5, null, [], {},
      activeRow({metrics: 'old'}), activeRow({extra: {a: [1, f(2), 'x', null, true]}}),
    ]) {
      add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management: managed([row, activeRow()])})]});
    }
  });

  group('the lifecycle duration: ints stay ints, floats are repr, reversed and huge windows', () => {
    const dur = (over: Record<string, unknown>) => call({management: managed([{name: 'd', created: 10, source: 'observed-stop', agent_type: 'claude', lifecycle: 'stopped-observed', time: 20, ...over}]), raw: []});
    const cases = [
      {}, {created: f(10.5)}, {time: f(20.25)}, {created: f(1e16), time: f(1.5e16)}, {created: f(1e-5), time: f(2e-5)}, {created: 20, time: 10}, {created: 10, time: 10},
      {created: f(-1e308), time: f(1e308)}, {created: -5, time: 5}, {created: f(0.1), time: f(0.30000000000000004)}, {created: 2305843918, time: 2305843919},
      {created: 1e3, time: 2e3}, {created: f(-0.0), time: 0}, {created: -9007199254740991, time: 9007199254740991},
    ];
    for (const over of cases) add({tables: [TABLE], assoc: direct, calls: [dur(over)]});
    for (const now of [f(200), f(1e16), f(-3), f(0.1 + 0.2), f(123456789.123456789)]) {
      add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({now, monotonic: f(1)})]});
    }
    add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management: managed([activeRow({created: f(300)})])})]});
    add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management: managed([activeRow({created: f(-1e308)})]), now: f(1e308)})]});
  });

  group('the shape of the management object is kept and only sessions and observability change', () => {
    const rows = [activeRow()];
    for (const management of [
      {sessions: rows}, {z: 1, sessions: rows, a: {b: [1]}, observability: 'old'}, {state: 'observed'}, {state: 'observed', sessions: 'rows'}, {sessions: null},
      [], null, 'x', 7, {sessions: rows, 'é': 'ü', n: f(1.5), big: 12345678901234567890}, {sessions: [], observability: {window: 1}},
    ]) {
      add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77, calls: [call({management}), call({management, listed: false})]});
    }
  });

  group('the capacity bound: 200 sorted identities, ties and numeric identity equality', () => {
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
    add({tables: [{}], assoc: {map}, read_process: reads, start_default: 'pid', clock: 10, calls: [call({raw, management: managed(rows), now: f(300), monotonic: f(30)})]});
    // a tie: 1 and 1.0 name one identity
    add({tables: [TABLE], assoc: direct, read_process: {'202': [reading()]}, start_default: 77,
      calls: [call({raw: [hostRow({created: 100}), hostRow({created: f(100)})], management: managed([activeRow({created: 100}), activeRow({created: f(100)})])})]});
  });

  group('state across calls: a baseline survives while the identity is tracked and goes when it is not', () => {
    const readings = {'202': [reading(), reading({cpu_ticks: 50}), reading({cpu_ticks: 60}), reading({cpu_ticks: 70}), reading({cpu_ticks: 80})]};
    const base = {tables: [TABLE], assoc: direct, read_process: readings, start_default: 77, clock: 100};
    add({...base, calls: [
      call({}), call({now: f(230), monotonic: f(50)}),
      call({now: f(260), monotonic: f(80), management: managed([])}),
      call({now: f(290), monotonic: f(110)}),
      call({now: f(320), monotonic: f(140), listed: false}),
      call({now: f(350), monotonic: f(170)}),
    ]});
    add({...base, calls: [
      call({}), call({now: f(230), monotonic: f(50), management: managed([activeRow({created: f(101)})]), raw: [hostRow({created: f(101)})]}),
      call({now: f(260), monotonic: f(80)}),
    ]});
  });
}

const stat = (sid: number | string, utime: number | string, stime: number | string, start: number | string, comm = 'codex', extra = '') =>
  `101 (${comm}) S 1 101 ${sid} 0 101 4194304 100 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000 20 ${extra}\n`;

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

// ---------------------------------------------------------------- the /proc layouts

type Layout = {label: string; files: Record<string, string>};

function procfsLayouts(): Layout[] {
  const hex = (content: string | Buffer) => (typeof content === 'string' ? Buffer.from(content, 'utf8') : content).toString('hex');
  return [...layouts, ['no such process', {}] as [string, Record<string, string | Buffer>]].map(([label, files]) => ({
    label, files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, hex(content)])),
  }));
}

// ---------------------------------------------------------------- recording and checking

function record(enrich: Scenario[], procfs: Layout[]): string {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'observability-vectors-'));
  try {
    const answers = runPython(PY_ENRICH, JSON.stringify(enrich.map((s) => s.request)), scratch);
    assert.equal(answers.length, enrich.length);
    const root = path.join(scratch, 'proc');
    const pids = procfs.map((layout, index) => {
      const pid = 1000 + index;
      for (const [name, content] of Object.entries(layout.files)) {
        const file = path.join(root, String(pid), name);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, Buffer.from(content, 'hex'));
      }
      return pid;
    });
    const reads = runPython(PY_PROCFS, JSON.stringify({root, pids, page_size: PAGE_SIZE}), scratch);
    assert.equal(reads.length, procfs.length);
    // Python's own text of each answer is spliced in, never reparsed: a JavaScript number would round a large integer.
    const splice = (head: Record<string, unknown>, answer: string) => `${JSON.stringify(head).slice(0, -1)},${answer.slice(1)}`;
    const lines = enrich.map((s, i) => splice({label: s.label, request: s.request}, answers[i]));
    const layoutLines = procfs.map((l, i) => splice({label: l.label, files: l.files}, reads[i]));
    return `{"page_size":${PAGE_SIZE},\n"enrich":[\n${lines.join(',\n')}\n],\n"procfs":[\n${layoutLines.join(',\n')}\n]}\n`;
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

describe('observability vectors (ocaml/front_listing/test/vectors/observability.json)', () => {
  enrichScenarios();
  const procfs = procfsLayouts();

  test('the committed vectors were recorded from these inputs', {skip: WRITE}, () => {
    const committed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    assert.equal(committed.page_size, PAGE_SIZE);
    assert.deepStrictEqual(committed.enrich.map((e: Scenario) => ({label: e.label, request: e.request})), scenarios,
      'the enrich scenarios changed: regenerate with MESH_WRITE_VECTORS=1');
    assert.deepStrictEqual(committed.procfs.map((l: Layout) => ({label: l.label, files: l.files})), procfs,
      'the /proc layouts changed: regenerate with MESH_WRITE_VECTORS=1');
    for (const e of committed.enrich) assert.equal(e.out.length, JSON.parse(e.request.replace(/-?\bNaN\b|-?\bInfinity\b/g, 'null')).calls.length, e.label);
  });

  test('MESH_WRITE_VECTORS=1: record observability.py\'s answers', {skip: !WRITE}, () => {
    assert.ok(fs.existsSync(path.join(REPO, 'observability.py')), 'observability.py is gone: the vectors can no longer be recorded');
    fs.mkdirSync(path.dirname(FILE), {recursive: true});
    fs.writeFileSync(FILE, record(scenarios, procfs));
  });
});
