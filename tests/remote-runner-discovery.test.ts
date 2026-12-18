// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test, {describe} from 'node:test';
import {observeAttachment} from '../static/runner-attachment-status.ts';
import {discoverRemoteRegistrations, parseRemoteRegistrations} from '../static/remote-runner-discovery.ts';

test('discovery identifies registrations without claiming presence', async () => {
  const calls: AbortSignal[] = [];
  const read = async (signal: AbortSignal) => {
    calls.push(signal);
    return new Response(JSON.stringify([{registration_id: 'registration-1', runner_id: 'runner-1'}]),
      {headers: {'Content-Type': 'application/json'}});
  };
  const signal = new AbortController().signal;
  assert.deepEqual(await discoverRemoteRegistrations(signal, read),
    {kind: 'ready', registrations: [{registrationId: 'registration-1', runnerId: 'runner-1'}]});
  assert.deepEqual(calls, [signal]);
});

test('malformed, duplicate, and unbounded listings fail closed', () => {
  assert.equal(parseRemoteRegistrations([{registration_id: 'same', runner_id: 'one'},
    {registration_id: 'same', runner_id: 'two'}]), null);
  assert.equal(parseRemoteRegistrations([{registration_id: '<unsafe>', runner_id: '\n'}]), null);
  assert.equal(parseRemoteRegistrations(Array.from({length: 1001}, (_, i) =>
    ({registration_id: String(i), runner_id: 'runner'}))), null);
});

test('authorization failure and invalid response do not show an empty healthy list', async () => {
  const denied = async () => new Response(null, {status: 403});
  assert.deepEqual(await discoverRemoteRegistrations(new AbortController().signal, denied),
    {kind: 'unauthorized'});
  const invalid = async () => new Response('{}');
  assert.deepEqual(await discoverRemoteRegistrations(new AbortController().signal, invalid),
    {kind: 'unavailable'});
});

describe('runner attachment and discovery', () => {
  const row = {request_id: 'a', expires_at: 1700000000};
  const attached = {...row, status: 'attached', runner_id: 'desk'};
  const registration = {runnerId: 'desk', registrationId: 'a'};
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

  test('an earlier registration of the same runner cannot confirm a new request', async () => {
    const earlier = {...registration, registrationId: 'previous'};
    const result = await observeAttachment('a', signal, async () => attached, async () =>
      ({kind: 'ready', registrations: [earlier]}));
    assert.equal(result.kind, 'inventory_pending');
  });

  test('registration requires one matching inventory entry and conveys no control', async () => {
    const read = async () => attached;
    assert.deepEqual(await observeAttachment('a', signal, read, async () => inventory),
      {kind: 'registered', registration});
    assert.equal((await observeAttachment('a', signal, read, async () =>
      ({kind: 'ready', registrations: []}))).kind, 'inventory_pending');
    assert.equal((await observeAttachment('a', signal, read, async () =>
      ({kind: 'ready', registrations: [registration, {...registration, registrationId: 'other'}]}))).kind, 'registered');
    assert.equal((await observeAttachment('a', signal, read, async () =>
      ({kind: 'ready', registrations: [registration, registration]}))).kind, 'unavailable');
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
});
