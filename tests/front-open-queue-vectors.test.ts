// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The open queue on the front's hub (ocaml/front_state/open_queue.ml) against opens.py: the same
// sequences of operations, with the clock given, through the probe front_state/test/open_queue_probe.exe
// and through opens.py itself (its clock replaced), compared after every operation: the result and the
// queue as pages read it.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {REPO} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';

const PROBE = nativeProbe('MESH_OPEN_QUEUE_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';

// opens.py with its clock read from each line; one line out per operation, as the probe.
const ORACLE = `
import json, sys, time
NOW = [0.0]
time.time = lambda: NOW[0]
first = json.loads(sys.stdin.readline())
NOW[0] = first["now"]
sys.path.insert(0, sys.argv[1])
import opens
print(json.dumps({"result": None, "queue": opens.snapshot()}), flush=True)
for line in sys.stdin:
    op = json.loads(line)
    NOW[0] = op["now"]
    result = None
    if op["op"] == "record":
        kind, session, identity = op["kind"], op["session"], op["identity"]
        if kind == "board-open":
            result = opens.record_board_open(session, identity)
        elif kind == "board-refresh":
            result = opens.record_board_refresh(session, identity)
        else:
            result = opens.record_demo_scene_open(session, identity, op.get("demo_id"))
    elif op["op"] == "discard":
        f = opens.discard_board_open if op["family"] == "board" else opens.discard_demo_scene_open
        f(op["session"], op.get("identity"))
    elif op["op"] == "document":
        opens._prune()
        opens.OPENS.append({"kind": "file", "target": op["target"], "seq": next(opens._sequence), "at": time.time(),
                            "session": None, "reload": False, "watch": False})
        del opens.OPENS[:-opens.KEEP_OPENS]
    elif op["op"] == "snapshot":
        live = op.get("live")
        result = opens.snapshot(None if live is None else {name: created for name, created in live})
    print(json.dumps({"result": result, "queue": opens.snapshot()}), flush=True)
`;

/** A deterministic sequence: small clock steps around the 12 s window, two names, three incarnations. */
function sequence(seed: number, length: number): Record<string, unknown>[] {
  let state = seed;
  const rand = (n: number): number => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state % n; };
  const pick = <T>(values: T[]): T => values[rand(values.length)]!;
  let now = 1_700_000_000 + seed + 0.125;
  const ops: Record<string, unknown>[] = [{op: 'create', now}];
  for (let i = 0; i < length; i += 1) {
    now += pick([0, 0, 0.5, 1, 3, 6, 11.9, 12, 13]);
    const session = pick(['a', 'b', 'c']);
    const identity = pick([1, 2, 1.5]);
    switch (rand(7)) {
      case 0: case 1:
        ops.push({op: 'record', kind: pick(['board-open', 'board-refresh', 'demo-scene-open']), session, identity, now}); break;
      case 2:
        ops.push({op: 'record', kind: 'demo-scene-open', session, identity, demo_id: pick(['d1', 'd2']), now}); break;
      case 3:
        ops.push({op: 'discard', family: pick(['board', 'demo']), session, identity: pick([null, identity]), now}); break;
      case 4:
        ops.push({op: 'document', target: `/tmp/doc${i}`, now}); break;
      default:
        ops.push({op: 'snapshot', live: pick([null, [['a', 1], ['b', 2]], [['a', 2], ['a', 1], ['c', 1.5]], []]), now});
    }
  }
  return ops;
}

const run = (command: string, args: string[], input: string, cwd: string): Record<string, unknown>[] => {
  const result = spawnSync(command, args, {input, cwd, encoding: 'utf8', maxBuffer: 1 << 28});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').map(line => JSON.parse(line));
};

test('the native board queue preserves the closed shape, expiry and incarnation', () => {
  const now = 1_700_000_000;
  const create = {op: 'create', now};
  const record = (at = now, identity = 1, kind = 'board-open') => ({op: 'record', kind, session: 'alpha', identity, now: at});
  const discard = (identity: number) => ({op: 'discard', family: 'board', session: 'alpha', identity, now});
  const snapshot = (at: number, live?: [string, number][]) => ({op: 'snapshot', now: at, live});
  const doc = (n: number) => ({op: 'document', target: `/tmp/doc${n}`, now});
  const send = (...ops: Record<string, unknown>[]) => run(PROBE, [], [create, ...ops].map(op => JSON.stringify(op)).join('\n') + '\n', REPO).slice(1);
  const only = (row: Record<string, unknown>) => {
    assert.ok(Array.isArray(row.queue));
    assert.equal(row.queue.length, 1);
    return row.queue[0];
  };

  const [first, coalesced, renewed] = send(record(), record(now + 11.999), record(now + 12));
  assert.equal(first!.result, true);
  const seq = only(first!).seq;
  assert.ok(seq > 10 ** 12);
  assert.deepEqual(only(first!), {kind: 'board-open', session: 'alpha', seq, at: now});
  assert.deepEqual(coalesced, {result: false, queue: first!.queue});
  assert.equal(renewed!.result, true);
  assert.ok(only(renewed!).seq > seq);

  const [file, , expired] = send(doc(1), record(), snapshot(now + 12));
  assert.deepEqual(expired, {result: file!.queue, queue: file!.queue});
  const bounded = send(...Array.from({length: 24}, (_, n) => doc(n)), record()).at(-1)!;
  assert.ok(Array.isArray(bounded.queue));
  assert.equal(bounded.queue.length, 20);
  assert.equal(bounded.queue.at(-1)!.kind, 'board-open');

  const [, reused, next] = send(record(), snapshot(now, [['alpha', 2]]), record(now, 2));
  assert.deepEqual(reused, {result: [], queue: []});
  assert.equal(next!.result, true);
  assert.deepEqual(only(next!), {kind: 'board-open', session: 'alpha', seq: seq + 1, at: now});

  const [, refresh, duplicate, staleDiscard, currentDiscard] = send(record(now, 2), record(now, 2, 'board-refresh'),
    record(now, 2, 'board-refresh'), discard(1), discard(2));
  assert.equal(refresh!.result, true);
  assert.ok(Array.isArray(refresh!.queue));
  assert.deepEqual(refresh.queue.map(entry => entry.kind), ['board-open', 'board-refresh']);
  assert.deepEqual(refresh.queue[1], {kind: 'board-refresh', session: 'alpha', seq: seq + 1, at: now});
  assert.deepEqual(duplicate, {result: false, queue: refresh.queue});
  assert.deepEqual(staleDiscard, {result: null, queue: refresh.queue});
  assert.deepEqual(currentDiscard, {result: null, queue: []});
  const [, noLongerLive] = send(record(now, 1, 'board-refresh'), snapshot(now, [['alpha', 2]]));
  assert.deepEqual(noLongerLive, {result: [], queue: []});
});

test('the open queue answers as opens.py, operation by operation', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'open-queue-'));
  try {
    let compared = 0;
    let refused = 0, full = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const ops = sequence(seed, 250);
      const input = ops.map(op => JSON.stringify(op)).join('\n') + '\n';
      const python = run(PYTHON, ['-I', '-c', ORACLE, REPO], input, scratch);
      const ocaml = run(PROBE, [], input, scratch);
      assert.equal(ocaml.length, python.length);
      for (let i = 0; i < ops.length; i += 1)
        assert.deepEqual(ocaml[i], python[i], `seed ${seed}, operation ${i}: ${JSON.stringify(ops[i])}`);
      compared += ops.length;
      refused += python.filter(r => r.result === false).length;
      full += python.filter(r => Array.isArray(r.queue) && r.queue.length === 20).length;
    }
    // the sequences reached a refused duplicate and a full queue
    assert.ok(compared >= 3000);
    assert.ok(refused > 0, 'a duplicate command was refused');
    assert.ok(full > 0, 'the queue was full');
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});
