// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {observeAttachment} from '../static/runner-attachment-status.ts';

const row = {request_id: 'a', expires_at: 1700000000};
const attached = {...row, status: 'attached', runner_id: 'desk'};
const registration = {runnerId: 'desk', registrationId: 'reg'};
const inventory = {kind: 'ready', registrations: [registration]} as const;
const {signal} = new AbortController();

for (const status of ['pending_local_confirmation', 'checking', 'expired', 'refused']) {
  test(status, async () => {
    let reads = 0;
    assert.deepEqual(await observeAttachment('a', signal, async () => ({...row, status}),
      async () => { reads++; return inventory; }), {kind: status});
    assert.equal(reads, 0);
  });
}

test('wrong request, malformed or unexpected status never reaches discovery', async () => {
  let reads = 0;
  for (const value of [null, {...attached, request_id: 'b'}, {...attached, expires_at: 1.5},
    {...attached, status: 'checking'}, {...attached, runner_id: ''}, {...row, status: 'attached'},
    {...row, status: 'online'}, {...attached, extra: true}]) {
    assert.equal((await observeAttachment('a', signal, async () => value,
      async () => { reads++; return inventory; })).kind, 'unavailable');
  }
  assert.equal(reads, 0);
});

test('registration requires one matching inventory entry and conveys no control', async () => {
  const read = async () => attached;
  assert.deepEqual(await observeAttachment('a', signal, read, async () => inventory),
    {kind: 'registered', registration});
  assert.equal((await observeAttachment('a', signal, read, async () =>
    ({kind: 'ready', registrations: []}))).kind, 'inventory_pending');
  assert.equal((await observeAttachment('a', signal, read, async () =>
    ({kind: 'ready', registrations: [registration, {...registration, registrationId: 'other'}]}))).kind, 'unavailable');
  assert.equal((await observeAttachment('a', signal, read, async () => ({kind: 'unauthorized'}))).kind, 'unauthorized');
});

for (const phase of ['status', 'inventory']) {
  test('account changed during ' + phase, async () => {
    const controller = new AbortController();
    const result = await observeAttachment('a', controller.signal, async () => {
      if (phase === 'status') controller.abort();
      return attached;
    }, async () => { controller.abort(); return inventory; });
    assert.equal(result.kind, 'stale');
  });
}

test('uncertain read is never retried', async () => {
  let reads = 0;
  const result = await observeAttachment('a', signal, async () => {
    reads++;
    throw new Error('timeout');
  }, async () => inventory);
  assert.equal(result.kind, 'unavailable');
  assert.equal(reads, 1);
});
