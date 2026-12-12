// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {discoverRemoteRegistrations, parseRemoteRegistrations} from '../static/remote-runner-discovery.ts';

test('discovery identifies registrations without claiming presence', async () => {
  const calls: unknown[] = [];
  const request = (async (input: unknown, init: unknown) => {
    calls.push([input, init]);
    return new Response(JSON.stringify([{registration_id: 'registration-1', runner_id: 'runner-1'}]),
      {headers: {'Content-Type': 'application/json'}});
  }) as typeof fetch;
  assert.deepEqual(await discoverRemoteRegistrations('csrf-1', new AbortController().signal, request),
    {kind: 'ready', registrations: [{registrationId: 'registration-1', runnerId: 'runner-1'}]});
  const [input, init] = calls[0] as [string, RequestInit];
  assert.equal(input, '/discovery');
  assert.deepEqual({method: init.method, credentials: init.credentials, cache: init.cache, redirect: init.redirect,
    headers: init.headers}, {method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: {'X-ID-CSRF': 'csrf-1'}});
});

test('malformed, duplicate, and unbounded listings fail closed', () => {
  assert.equal(parseRemoteRegistrations([{registration_id: 'same', runner_id: 'one'},
    {registration_id: 'same', runner_id: 'two'}]), null);
  assert.equal(parseRemoteRegistrations([{registration_id: '<unsafe>', runner_id: '\n'}]), null);
  assert.equal(parseRemoteRegistrations(Array.from({length: 1001}, (_, i) =>
    ({registration_id: String(i), runner_id: 'runner'}))), null);
});

test('authorization failure and invalid response do not show an empty healthy list', async () => {
  const denied = (async () => new Response(null, {status: 403})) as typeof fetch;
  assert.deepEqual(await discoverRemoteRegistrations('csrf-1', new AbortController().signal, denied),
    {kind: 'unauthorized'});
  const invalid = (async () => new Response('{}')) as typeof fetch;
  assert.deepEqual(await discoverRemoteRegistrations('csrf-1', new AbortController().signal, invalid),
    {kind: 'unavailable'});
});
