// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createHostedRunnerSignaling, resolveHostedRunnerPin} from '../static/hosted-runner-signaling.ts';

const selected = {id: 'A'.repeat(43), runner: {registrationId: 'reg-1', runnerId: 'runner-1'}};
const pin = 'aa:'.repeat(31) + 'aa';

test('runner pin and signaling use same-origin CSRF requests and exact server contracts', async () => {
  const calls: {path: string; init: RequestInit}[] = [];
  const fetcher: typeof fetch = async (path, init) => {
    calls.push({path: String(path), init: init ?? {}});
    if (path === '/coordination/v1/runner-pin') return Response.json({sha256: pin});
    if (path === '/coordination/v1/receive') return Response.json([{sequence: 0,
      message: {version: 1, kind: 'end'}}]);
    if (path === '/coordination/v1/submit') return Response.json({status: 'accepted'});
    throw new Error('unexpected path');
  };
  const api = createHostedRunnerSignaling(fetcher, 'csrf-1', selected);
  const abort = new AbortController().signal;
  assert.equal(await resolveHostedRunnerPin(fetcher, 'csrf-1', selected.runner, abort), pin.toUpperCase());
  assert.deepEqual(await api.signaling.receive(-1, abort), [{sequence: 0,
    message: {version: 1, kind: 'end'}}]);
  await api.signaling.submit(0, {version: 1, kind: 'end'}, abort);
  assert.deepEqual(calls.map(call => call.path), ['/coordination/v1/runner-pin',
    '/coordination/v1/receive', '/coordination/v1/submit']);
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {runner_id: 'runner-1', registration_id: 'reg-1'});
  assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), {id: selected.id, after: -1});
  assert.deepEqual(JSON.parse(String(calls[2]?.init.body)), {id: selected.id, sequence: 0,
    message: {version: 1, kind: 'end'}});
  for (const {init} of calls) {
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(new Headers(init.headers).get('X-ID-CSRF'), 'csrf-1');
  }
});

test('malformed or unapproved runner pins fail closed', async () => {
  for (const value of [{sha256: 'not-a-pin'}, {sha256: pin, extra: true}, null]) {
    await assert.rejects(resolveHostedRunnerPin(async () => Response.json(value), 'csrf-1',
      selected.runner, new AbortController().signal));
  }
  const denied = await resolveHostedRunnerPin(async () => new Response(null, {status: 404}), 'csrf-1',
    selected.runner, new AbortController().signal);
  assert.equal(denied, null);
});

test('uncertain submit and malformed receive results are never accepted', async () => {
  const submit = createHostedRunnerSignaling(async () => Response.json({status: 'unknown'}), 'csrf-1', selected);
  await assert.rejects(submit.signaling.submit(0, {version: 1, kind: 'end'}, new AbortController().signal));
  for (const value of [[{sequence: -1, message: {version: 1, kind: 'end'}}], [{sequence: 0, message: {}, extra: true}]]) {
    const receive = createHostedRunnerSignaling(async () => Response.json(value), 'csrf-1', selected);
    await assert.rejects(receive.signaling.receive(-1, new AbortController().signal));
  }
});
