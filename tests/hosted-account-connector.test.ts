// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createHostedAccountConnector} from '../static/hosted-account-connector.ts';

const id = 'a'.repeat(43);
const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
const pairing = async (actual: typeof runner) => ({runner: actual,
  protocol: 'legacy-exact' as const, session: {name: 'exact', created: 123},
  browserCertificate: {getFingerprints: () => [{algorithm: 'sha-256', value: 'AA:'.repeat(31) + 'AA'}]} as unknown as RTCCertificate,
  requestScoped: async () => new Response()});

test('hosted account uses the exact same-origin context, discovery and selection requests', async () => {
  const calls: {path: string; init: RequestInit}[] = [];
  const fetcher: typeof fetch = async (path, init) => {
    calls.push({path: String(path), init: init ?? {}});
    if (path === '/session/context') return Response.json({csrf: 'csrf-1'});
    if (path === '/discovery') return Response.json([{registration_id: 'reg-1', runner_id: 'runner-1'}]);
    if (path === '/coordination/v1/select') return Response.json({id}, {status: 201});
    if (path === '/coordination/v1/runner-pin') return Response.json({sha256: 'BB:'.repeat(31) + 'BB'});
    throw Error('unexpected path');
  };
  const connector = createHostedAccountConnector(fetcher, pairing, () => {});
  assert.equal(await connector.restore(), 'ready');
  assert.deepEqual(await (await connector.readDiscovery(new AbortController().signal)).json(),
    [{registration_id: 'reg-1', runner_id: 'runner-1'}]);
  assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'accepted');
  assert.deepEqual(connector.selection(), {id, runner});
  assert.deepEqual(calls.slice(0, 4).map(call => call.path),
    ['/session/context', '/discovery', '/coordination/v1/runner-pin', '/coordination/v1/select']);
  for (const {init} of calls) {
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
  }
  assert.deepEqual(calls.slice(0, 4).map(({init}) => init.body), ['{}', '',
    JSON.stringify({runner_id: 'runner-1', registration_id: 'reg-1'}),
    JSON.stringify({registration_id: 'reg-1', runner_id: 'runner-1', browser_sha256: 'AA:'.repeat(31) + 'AA'})]);
  assert.equal(new Headers(calls[0]?.init.headers).get('X-ID-Session-Context'), '1');
  assert.equal(new Headers(calls[0]?.init.headers).get('Content-Type'), 'application/json');
  assert.equal(new Headers(calls[1]?.init.headers).get('X-ID-CSRF'), 'csrf-1');
  assert.equal(new Headers(calls[3]?.init.headers).get('X-ID-CSRF'), 'csrf-1');
  assert.equal(new Headers(calls[3]?.init.headers).get('Content-Type'), 'application/json');
  connector.end();
  assert.equal(connector.selection(), null);
  assert.equal((await connector.readDiscovery(new AbortController().signal)).status, 401);
  assert.ok(calls.length <= 4, 'sign-out never probes or selects again');
});

test('hosted follow result carries the exact selection attempt signal', async () => {
  let report!: (signal: AbortSignal) => void;
  const reported = new Promise<AbortSignal>(resolve => { report = resolve; });
  const connector = createHostedAccountConnector(async path => {
    if (path === '/session/context') return Response.json({csrf: 'csrf-1'});
    if (path === '/coordination/v1/runner-pin') return Response.json({sha256: 'BB:'.repeat(31) + 'BB'});
    if (path === '/coordination/v1/select') return Response.json({id}, {status: 201});
    throw new Error('unexpected path');
  }, pairing, () => {}, undefined, (_runner, _state, attemptSignal) => report(attemptSignal));
  const attempt = new AbortController();
  try {
    assert.equal(await connector.restore(), 'ready');
    assert.equal(await connector.selectRegistration(runner, attempt.signal), 'accepted');
    assert.equal(await reported, attempt.signal);
  } finally { connector.end(); }
});

test('denied, unavailable and malformed contexts never enable runner requests', async () => {
  for (const [response, expected] of [
    [new Response(null, {status: 401}), 'unauthorized'],
    [new Response(null, {status: 403}), 'unauthorized'],
    [new Response(null, {status: 503}), 'unavailable'],
    [Response.json({csrf: ''}), 'unavailable'],
  ] as const) {
    let calls = 0;
    const connector = createHostedAccountConnector(async () => { calls++; return response; }, pairing, () => {});
    assert.equal(await connector.restore(), expected);
    assert.equal((await connector.readDiscovery(new AbortController().signal)).status, 401);
    assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'unavailable');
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
      if (path === '/coordination/v1/runner-pin') return Response.json({sha256: 'BB:'.repeat(31) + 'BB'});
      selections++;
      return response;
    }, pairing, () => {});
    assert.equal(await connector.restore(), 'ready');
    if (response.status === 403 || response.status === 429)
      assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'refused');
    else await assert.rejects(connector.selectRegistration(runner, new AbortController().signal));
    assert.equal(selections, 1);
    assert.equal(connector.selection(), null);
  }
});

test('selection fails closed when the host has no independently provisioned browser pairing', async () => {
  let selections = 0;
  const connector = createHostedAccountConnector(async path => {
    if (path === '/session/context') return Response.json({csrf: 'csrf-1'});
    selections++;
    return Response.json({id}, {status: 201});
  });
  assert.equal(await connector.restore(), 'ready');
  assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'unpaired');
  assert.equal(selections, 0, 'no selection is created without an independently provisioned certificate');
});

test('unsupported TURN or relay-only pairing is rejected before one-shot selection', async () => {
  for (const rtcConfig of [
    {iceServers: [{urls: 'turn:relay.example.test'}]},
    {iceServers: [{urls: ['stun:stun.example.test', 'turns:relay.example.test']}]},
    {iceTransportPolicy: 'relay' as RTCIceTransportPolicy, iceServers: []},
  ]) {
    const calls: string[] = [];
    const connector = createHostedAccountConnector(async path => {
      calls.push(String(path));
      if (path === '/session/context') return Response.json({csrf: 'csrf-1'});
      throw new Error('unsupported pairing reached coordinator');
    }, async actual => ({...await pairing(actual), rtcConfig} as Awaited<ReturnType<typeof pairing>> & {rtcConfig: RTCConfiguration}),
    () => {});
    assert.equal(await connector.restore(), 'ready');
    assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'unpaired');
    assert.deepEqual(calls, ['/session/context']);
  }
});

test('selection fails closed when no host accepts the read-only transport', async () => {
  let selections = 0;
  const connector = createHostedAccountConnector(async path => {
    if (path === '/session/context') return Response.json({csrf: 'csrf-1'});
    selections++;
    return Response.json({id}, {status: 201});
  }, pairing);
  assert.equal(await connector.restore(), 'ready');
  assert.equal(await connector.selectRegistration(runner, new AbortController().signal), 'unavailable');
  assert.equal(selections, 0, 'selection requires a host transport consumer');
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

  let releasePin!: (response: Response) => void;
  const lateSelection = createHostedAccountConnector(async path =>
    path === '/session/context' ? Response.json({csrf: 'csrf-1'}) :
      new Promise<Response>(resolve => { releasePin = resolve; }), pairing, () => {});
  assert.equal(await lateSelection.restore(), 'ready');
  const selecting = lateSelection.selectRegistration(runner, new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  lateSelection.end();
  releasePin(Response.json({sha256: 'BB:'.repeat(31) + 'BB'}));
  await assert.rejects(selecting, {name: 'AbortError'});
  assert.equal(lateSelection.selection(), null);
});
