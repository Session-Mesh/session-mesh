// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createHostedAccountConnector} from '../static/hosted-account-connector.ts';

const id = 'a'.repeat(43);
const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};

test('hosted account uses the exact same-origin context, discovery and selection requests', async () => {
  const calls: {path: string; init: RequestInit}[] = [];
  const fetcher: typeof fetch = async (path, init) => {
    calls.push({path: String(path), init: init ?? {}});
    if (path === '/session/context') return Response.json({csrf: 'csrf-1'});
    if (path === '/discovery') return Response.json([{registration_id: 'reg-1', runner_id: 'runner-1'}]);
    if (path === '/coordination/v1/select') return Response.json({id}, {status: 201});
    throw Error('unexpected path');
  };
  const connector = createHostedAccountConnector(fetcher);
  assert.equal(await connector.restore(), 'ready');
  assert.deepEqual(await (await connector.readDiscovery(new AbortController().signal)).json(),
    [{registration_id: 'reg-1', runner_id: 'runner-1'}]);
  assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'accepted');
  assert.deepEqual(connector.selection(), {id, runner});
  assert.deepEqual(calls.map(call => call.path),
    ['/session/context', '/discovery', '/coordination/v1/select']);
  for (const {init} of calls) {
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
  }
  assert.deepEqual(calls.map(({init}) => init.body), ['{}', '',
    JSON.stringify({registration_id: 'reg-1', runner_id: 'runner-1'})]);
  assert.equal(new Headers(calls[0]?.init.headers).get('X-ID-Session-Context'), '1');
  assert.equal(new Headers(calls[0]?.init.headers).get('Content-Type'), 'application/json');
  assert.equal(new Headers(calls[1]?.init.headers).get('X-ID-CSRF'), 'csrf-1');
  assert.equal(new Headers(calls[2]?.init.headers).get('X-ID-CSRF'), 'csrf-1');
  assert.equal(new Headers(calls[2]?.init.headers).get('Content-Type'), 'application/json');
  connector.end();
  assert.equal(connector.selection(), null);
  assert.equal((await connector.readDiscovery(new AbortController().signal)).status, 401);
  assert.equal(calls.length, 3, 'sign-out never probes or selects again');
});

test('denied, unavailable and malformed contexts never enable runner requests', async () => {
  for (const [response, expected] of [
    [new Response(null, {status: 401}), 'unauthorized'],
    [new Response(null, {status: 403}), 'unauthorized'],
    [new Response(null, {status: 503}), 'unavailable'],
    [Response.json({csrf: ''}), 'unavailable'],
  ] as const) {
    let calls = 0;
    const connector = createHostedAccountConnector(async () => { calls++; return response; });
    assert.equal(await connector.restore(), expected);
    assert.equal((await connector.readDiscovery(new AbortController().signal)).status, 401);
    assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'refused');
    assert.equal(calls, 1);
  }
});

test('refusal and uncertain selection are not retried or mistaken for a connection', async () => {
  for (const response of [new Response(null, {status: 403}),
    new Response(null, {status: 429}), new Response(null, {status: 503}),
    Response.json({id: 'bad'}, {status: 201})]) {
    let selections = 0;
    const connector = createHostedAccountConnector(async path => {
      if (path === '/session/context') return Response.json({csrf: 'csrf-1'});
      selections++;
      return response;
    });
    assert.equal(await connector.restore(), 'ready');
    if (response.status === 403 || response.status === 429)
      assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'refused');
    else await assert.rejects(connector.selectRegistration(runner, new AbortController().signal));
    assert.equal(selections, 1);
    assert.equal(connector.selection(), null);
  }
});

test('ending a session invalidates a late context or selection result', async () => {
  let releaseContext!: (response: Response) => void;
  const lateContext = createHostedAccountConnector(async () =>
    new Promise<Response>(resolve => { releaseContext = resolve; }));
  const restoring = lateContext.restore();
  lateContext.end();
  releaseContext(Response.json({csrf: 'late'}));
  assert.equal(await restoring, 'unavailable');
  assert.equal((await lateContext.readDiscovery(new AbortController().signal)).status, 401);

  let releaseSelection!: (response: Response) => void;
  const lateSelection = createHostedAccountConnector(async path =>
    path === '/session/context' ? Response.json({csrf: 'csrf-1'}) :
      new Promise<Response>(resolve => { releaseSelection = resolve; }));
  assert.equal(await lateSelection.restore(), 'ready');
  const selecting = lateSelection.selectRegistration(runner, new AbortController().signal);
  lateSelection.end();
  releaseSelection(Response.json({id}, {status: 201}));
  await assert.rejects(selecting, {name: 'AbortError'});
  assert.equal(lateSelection.selection(), null);
});
