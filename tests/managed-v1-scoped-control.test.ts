// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createManagedV1ScopedControl, parseScopedSnapshotRequest} from
  '../backend/readonly-runner/managed-v1-scoped-control.ts';

const selected = {name: 'alpha', created: 123.5};
const request = (seq = 1) => JSON.stringify({v: 3, t: 'inventory_snapshot_v1_request',
  seq, ...selected});

function channel() {
  const sent: unknown[] = [];
  return {readyState: 'open', sent, send(text: string) { sent.push(JSON.parse(text)); },
    close() { this.readyState = 'closed'; }};
}

test('snapshot request is exact and bound to selected incarnation', () => {
  assert.deepEqual(parseScopedSnapshotRequest(request(), selected), JSON.parse(request()));
  for (const data of [JSON.stringify({...JSON.parse(request()), created: 124}),
    JSON.stringify({...JSON.parse(request()), url: '/api/sessions'}),
    JSON.stringify({...JSON.parse(request()), seq: 0}), '{bad'])
    assert.throws(() => parseScopedSnapshotRequest(data, selected), /scoped_snapshot_request_invalid/);
});

test('a verified read-only projection sends only the exact row', async () => {
  const wire = channel();
  const row = {kind: 'mesh', id: 'alpha', name: 'alpha', created: 123.5};
  const control = createManagedV1ScopedControl(wire, selected,
    {project: async session => {
      assert.deepEqual(session, selected);
      return {kind: 'row', row};
    }}, new AbortController().signal);
  await control.handle(request());
  assert.deepEqual(wire.sent, [{v: 3, t: 'inventory_snapshot_v1_result', seq: 1,
    ...selected, row}]);
  await assert.rejects(control.handle(request()), /scoped_snapshot_sequence_invalid/);
  let writerOpen = true;
  control.setInteractiveGranted(true, () => writerOpen);
  await control.handle(request(2));
  assert.deepEqual(wire.sent[1], {v: 3, t: 'inventory_snapshot_v1_result', seq: 2,
    ...selected, row: {...row, pty_capabilities: ['acknowledged_input_v1']}});
  writerOpen = false;
  await control.handle(request(3));
  assert.deepEqual(wire.sent[2], {v: 3, t: 'inventory_snapshot_v1_result', seq: 3,
    ...selected, row});
  control.setInteractiveGranted(false);
  control.close();
});

test('unavailable and out-of-scope errors never fabricate an empty row', async () => {
  for (const kind of ['unavailable', 'out_of_scope'] as const) {
    const wire = channel();
    const control = createManagedV1ScopedControl(wire, selected,
      {project: async () => ({kind})}, new AbortController().signal);
    await control.handle(request());
    assert.deepEqual(wire.sent, [{v: 3, t: 'inventory_snapshot_v1_error', seq: 1,
      reason: kind}]);
    control.close();
  }
});

test('a faulty projector cannot forward another incarnation or global fields', async () => {
  for (const row of [
    {kind: 'mesh', id: 'alpha', name: 'alpha', created: 124},
    {kind: 'mesh', id: 'alpha', name: 'alpha', created: 123.5, top: {private: true}},
  ]) {
    const wire = channel();
    const control = createManagedV1ScopedControl(wire, selected,
      {project: async () => ({kind: 'row', row})}, new AbortController().signal);
    await assert.rejects(control.handle(request()), /scoped_snapshot_row_invalid/);
    assert.equal(wire.readyState, 'closed');
    assert.deepEqual(wire.sent, []);
    control.close();
  }
});

test('concurrent request and abort cannot emit a late row', async () => {
  const wire = channel();
  const parent = new AbortController();
  let release!: (value: {kind: 'row'; row: Record<string, unknown>}) => void;
  const control = createManagedV1ScopedControl(wire, selected,
    {project: () => new Promise(resolve => { release = resolve; })}, parent.signal);
  const pending = control.handle(request());
  await assert.rejects(control.handle(request(2)), /scoped_snapshot_sequence_invalid/);
  parent.abort();
  release({kind: 'row', row: {kind: 'mesh', id: 'alpha', name: 'alpha', created: 123.5}});
  await pending;
  assert.deepEqual(wire.sent, []);
  control.close();
});
