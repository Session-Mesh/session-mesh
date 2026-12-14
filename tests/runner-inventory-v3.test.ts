// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRunnerInventoryControl} from '../static/runner-inventory-v3.ts';

const session = {name: 'selected', created: 12};
const id = 'a'.repeat(43);
const row = {kind: 'mesh', id: session.name, name: session.name, created: session.created, ready: true};

function fixture() {
  const sent: Record<string, unknown>[] = [];
  let closed = 0;
  const channel = {readyState: 'open' as RTCDataChannelState,
    send(text: string) {sent.push(JSON.parse(text));}, close() {closed++; channel.readyState = 'closed';}};
  const aborter = new AbortController();
  const control = createRunnerInventoryControl(channel, session, id, aborter.signal);
  return {control, sent, aborter, get closed() {return closed;}};
}

test('one direct exact row becomes a scoped sessions response', async () => {
  const f = fixture();
  const pending = f.control.request('/api/sessions');
  assert.deepEqual(f.sent, [{v: 3, t: 'inventory_snapshot_v1_request', seq: 1,
    name: session.name, created: session.created}]);
  assert.equal(f.control.receive(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_result', seq: 1,
    name: session.name, created: session.created, row})), true);
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), {mesh: [row], external: [],
    transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: id}}});
  f.control.close();
});

test('unsupported routes and parallel requests never reach the channel', async () => {
  const f = fixture();
  assert.throws(() => f.control.request('/api/config'), /runner_inventory_request_unsupported/);
  assert.throws(() => f.control.request('/api/sessions', {method: 'POST'}), /runner_inventory_request_unsupported/);
  const pending = f.control.request('/api/sessions');
  assert.throws(() => f.control.request('/api/sessions'), /runner_inventory_unavailable/);
  assert.equal(f.sent.length, 1);
  f.control.close();
  await assert.rejects(pending, /runner_inventory_unavailable/);
});

test('substituted tuple, global fields and stale seq close without a successful response', async () => {
  for (const change of [{name: 'other'}, {row: {...row, top: {secret: true}}}, {seq: 2}]) {
    const f = fixture();
    const pending = f.control.request('/api/sessions');
    assert.throws(() => f.control.receive(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_result',
      seq: 1, name: session.name, created: session.created, row, ...change})), /runner_inventory_/);
    await assert.rejects(pending, /runner_inventory_unavailable/);
    assert.ok(f.closed > 0);
  }
});

test('unavailable stays distinct, scope loss revokes and abort never retries', async () => {
  const f = fixture();
  const first = f.control.request('/api/sessions');
  f.control.receive(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_error', seq: 1,
    reason: 'unavailable'}));
  assert.equal((await first).status, 503);
  const second = f.control.request('/api/sessions');
  f.control.receive(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_error', seq: 2,
    reason: 'out_of_scope'}));
  assert.equal((await second).status, 403);
  assert.ok(f.closed > 0);
  assert.throws(() => f.control.request('/api/sessions'), /runner_inventory_unavailable/);
  const aborted = fixture();
  const signal = new AbortController();
  const uncertain = aborted.control.request('/api/sessions', {signal: signal.signal});
  signal.abort();
  await assert.rejects(uncertain, /runner_inventory_unavailable/);
  assert.equal(aborted.sent.length, 1);
});
