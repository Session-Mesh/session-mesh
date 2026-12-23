// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectPinnedRunner} from '../static/browser-runner-follow.ts';

const selection = {id: 'A'.repeat(43), registrationId: 'reg', runnerId: 'run'};

test('a missing independent pin fails before signaling or peer creation', async () => {
  let received = false, submitted = false;
  await assert.rejects(connectPinnedRunner({
    protocol: 'inventory-v2', selection, selectSession: async () => ({name: 'exact', created: 123}),
    browserCertificate: null as unknown as RTCCertificate,
    signal: new AbortController().signal,
    resolvePin: async actual => { assert.equal(actual, selection); return null; },
    signaling: {
      async receive() { received = true; return []; },
      async submit() { submitted = true; },
    },
    requestScoped: async () => new Response(),
  }), /runner_pin_unavailable/);
  assert.equal(received, false);
  assert.equal(submitted, false);
});

test('invalid selection fails before asking for a pin', async () => {
  let resolved = false;
  await assert.rejects(connectPinnedRunner({
    protocol: 'inventory-v2', selection: {...selection, id: 'short'},
    selectSession: async () => ({name: 'exact', created: 123}),
    browserCertificate: null as unknown as RTCCertificate,
    signal: new AbortController().signal,
    resolvePin: async () => { resolved = true; return null; },
    signaling: {async receive() { return []; }, async submit() {}},
    requestScoped: async () => new Response(),
  }), /runner_selection_invalid/);
  assert.equal(resolved, false);
});

test('an unknown protocol is rejected rather than silently falling back', async () => {
  let resolved = false;
  await assert.rejects(connectPinnedRunner({
    protocol: 'automatic' as 'inventory-v2', selection, selectSession: async () => null,
    browserCertificate: null as unknown as RTCCertificate,
    signal: new AbortController().signal,
    resolvePin: async () => { resolved = true; return null; },
    signaling: {async receive() { return []; }, async submit() {}},
    requestScoped: async () => new Response(),
  }), /runner_selection_invalid/);
  assert.equal(resolved, false);
});

test('mobile handoff ignores transient loss, recovers once and never reacts to manual teardown', async t => {
  const {watchNetworkHandoff} = await import('../static/browser-runner-follow.ts');
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const end of ['failed', 'closed', 'disconnected', 'cancel'] as const) {
    const peer = Object.assign(new EventTarget(), {connectionState: 'connected' as RTCPeerConnectionState});
    const lifetime = new AbortController();
    const loss = watchNetworkHandoff(peer, lifetime.signal);
    let count = 0;
    loss.addEventListener('abort', () => count++);
    const state = (next: RTCPeerConnectionState) => {
      peer.connectionState = next;
      peer.dispatchEvent(new Event('connectionstatechange'));
    };
    state('disconnected');
    t.mock.timers.tick(7999);
    state('connected');
    t.mock.timers.tick(10000);
    assert.equal(count, 0);
    state('disconnected');
    if (end === 'cancel') lifetime.abort();
    else state(end);
    assert.equal(count, end === 'failed' ? 1 : 0);
    t.mock.timers.tick(8000);
    assert.equal(count, end === 'failed' || end === 'disconnected' ? 1 : 0);
    lifetime.abort();
    state('failed');
    assert.equal(count, end === 'failed' || end === 'disconnected' ? 1 : 0);
  }
});

test('mobile handoff tracks ICE when the aggregate state lags behind a network change', async t => {
  const {watchNetworkHandoff} = await import('../static/browser-runner-follow.ts');
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const recovered of ['connected', 'completed'] as const) {
    const peer = Object.assign(new EventTarget(), {connectionState: 'disconnected' as RTCPeerConnectionState,
      iceConnectionState: 'disconnected' as RTCIceConnectionState});
    const lifetime = new AbortController();
    const loss = watchNetworkHandoff(peer, lifetime.signal);
    peer.dispatchEvent(new Event('connectionstatechange'));
    t.mock.timers.tick(7999);
    peer.iceConnectionState = recovered;
    // The timer may run before the queued ICE event after suspension.
    t.mock.timers.tick(10000);
    assert.equal(loss.aborted, false, 'a recovered ICE path keeps its terminal');
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
    peer.connectionState = 'connected';
    peer.iceConnectionState = 'disconnected';
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
    t.mock.timers.tick(7999);
    assert.equal(loss.aborted, false);
    peer.dispatchEvent(new Event('connectionstatechange'));
    t.mock.timers.tick(1);
    assert.equal(loss.aborted, true, 'a second outage keeps the original eight-second deadline');
    lifetime.abort();
  }
});

test('ICE failure reports loss once unless the user closed the connection', async t => {
  const {watchNetworkHandoff} = await import('../static/browser-runner-follow.ts');
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const end of ['failed', 'closed', 'cancel'] as const) {
    const peer = Object.assign(new EventTarget(), {connectionState: 'connected' as RTCPeerConnectionState,
      iceConnectionState: 'disconnected' as RTCIceConnectionState});
    const lifetime = new AbortController();
    const loss = watchNetworkHandoff(peer, lifetime.signal);
    let count = 0;
    loss.addEventListener('abort', () => count++);
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
    if (end === 'cancel') lifetime.abort();
    if (end === 'closed') peer.connectionState = 'closed';
    peer.iceConnectionState = 'failed';
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
    assert.equal(count, end === 'failed' ? 1 : 0);
    peer.dispatchEvent(new Event('connectionstatechange'));
    t.mock.timers.tick(9000);
    assert.equal(count, end === 'failed' ? 1 : 0);
    lifetime.abort();
  }
});

test('tab resume is single use and bound to the exact approval and fresh session identity', async () => {
  const {makeResumeHint, saveResumeHint, takeResumeHint, resumeRegistration, sameResumeApproval,
    resumeTerminal} = await import('../static/runner-resume.ts');
  const target = {name: 'terminal-example', created: 123.00025};
  const row = {runnerId: 'test-runner', registrationId: 'test-registration'};
  const {navigationApproval} = await import('./resume-approval-fixture.ts');
  const expiry = Math.floor(Date.now() / 1000) + 60;
  const approval = navigationApproval(expiry);
  const hint = await makeResumeHint(row, 'account-example', approval, target);
  let raw: string | null = null;
  const store = {getItem: () => raw, setItem: (_: string, value: string) => { raw = value; }, removeItem: () => { raw = null; }};
  // A late reconnect must not extend the saved selection for another week.
  assert.equal(hint.until, expiry * 1000);
  saveResumeHint(store, hint);
  for (const value of [...Object.values(target), ...Object.values(row), 'account-example', approval])
    assert.equal(String(raw).includes(String(value)), false);
  assert.deepEqual(takeResumeHint(store), hint);
  assert.equal(takeResumeHint(store), null);
  const other = {...row, registrationId: 'different'};
  assert.equal(await resumeRegistration(hint, [other, row]), row);
  assert.equal(await resumeRegistration(hint, [other]), undefined);
  assert.equal(await resumeRegistration(hint, [row, row]), undefined);
  assert.equal(await sameResumeApproval(hint, row, 'account-example', approval), true);
  assert.equal(await sameResumeApproval(hint, row, 'other', approval), false);
  assert.equal(await sameResumeApproval(hint, row, 'account-example', 'replaced'), false);
  assert.equal(await sameResumeApproval(hint, other, 'account-example', approval), false);
  const fresh = {...target, created: 123.00026};
  assert.equal(await resumeTerminal(hint, [fresh]), undefined);
  assert.deepEqual(await resumeTerminal(hint, [fresh, target]), target);
  saveResumeHint(store, {...hint, until: Date.now() - 1});
  assert.equal(takeResumeHint(store), null);
});

test('foreground recovery notices missed ICE events without restarting a healthy connection', async t => {
  const {watchNetworkHandoff} = await import('../static/browser-runner-follow.ts');
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const event of ['pageshow', 'visibilitychange', 'online']) {
    const doc = Object.assign(new EventTarget(), {hidden: true});
    const view = Object.assign(new EventTarget(), {document: doc});
    const wake = () => (event === 'visibilitychange' ? doc : view).dispatchEvent(new Event(event));
    for (const end of ['healthy', 'failed', 'disconnected', 'recovered', 'logout', 'closed']) {
      const lifetime = new AbortController();
      const peer = Object.assign(new EventTarget(), {connectionState: 'connected' as RTCPeerConnectionState,
        iceConnectionState: 'connected' as RTCIceConnectionState});
      const loss = watchNetworkHandoff(peer, lifetime.signal, view);
      let count = 0;
      loss.addEventListener('abort', () => count++);
      doc.hidden = true;
      if (end !== 'healthy') peer.iceConnectionState = 'disconnected';
      doc.dispatchEvent(new Event('visibilitychange'));
      t.mock.timers.tick(10000);
      assert.equal(count, 0, 'entering the background must not initiate recovery');
      doc.hidden = false;
      if (end === 'failed') peer.iceConnectionState = 'failed';
      if (end === 'closed') peer.connectionState = 'closed';
      if (end === 'logout') lifetime.abort();
      wake();
      assert.equal(count, end === 'failed' ? 1 : 0);
      t.mock.timers.tick(7999);
      if (end === 'recovered') peer.iceConnectionState = 'completed';
      wake();
      t.mock.timers.tick(1);
      assert.equal(count, end === 'failed' || end === 'disconnected' ? 1 : 0, event + ' ' + end);
      lifetime.abort();
    }
  }
});

test('offline and ICE share the grace period without retiring a healthy peer', async t => {
  const {watchNetworkHandoff} = await import('../static/browser-runner-follow.ts');
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const end of ['healthy', 'recovered', 'logout', 'disconnected', 'online']) {
    const view = Object.assign(new EventTarget(), {document: Object.assign(new EventTarget(), {hidden: false})});
    const lifetime = new AbortController();
    const peer = Object.assign(new EventTarget(), {connectionState: 'connected' as RTCPeerConnectionState,
      iceConnectionState: 'connected' as RTCIceConnectionState});
    const loss = watchNetworkHandoff(peer, lifetime.signal, view);
    view.dispatchEvent(new Event('offline'));
    t.mock.timers.tick(5000);
    if (end === 'online') view.dispatchEvent(new Event('online'));
    if (end !== 'healthy') peer.iceConnectionState = 'disconnected';
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
    t.mock.timers.tick(2999);
    assert.equal(loss.aborted, false);
    if (end === 'recovered') peer.iceConnectionState = 'connected';
    if (end === 'logout') lifetime.abort();
    t.mock.timers.tick(1);
    assert.equal(loss.aborted, end === 'disconnected', end);
    lifetime.abort();
  }
});

test('a late ICE disconnect counts elapsed offline time until online clears it', async t => {
  const {watchNetworkHandoff} = await import('../static/browser-runner-follow.ts');
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  t.mock.method(performance, 'now', () => Date.now());
  for (const end of ['expired', 'partial', 'online', 'logout']) {
    const view = Object.assign(new EventTarget(), {document: Object.assign(new EventTarget(), {hidden: false})});
    const lifetime = new AbortController();
    const peer = Object.assign(new EventTarget(), {connectionState: 'connected' as RTCPeerConnectionState,
      iceConnectionState: 'connected' as RTCIceConnectionState});
    const loss = watchNetworkHandoff(peer, lifetime.signal, view);
    view.dispatchEvent(new Event('offline'));
    t.mock.timers.tick(end === 'partial' ? 5000 : 8000);
    view.dispatchEvent(new Event('pageshow'));
    view.dispatchEvent(new Event('offline'));
    assert.equal(loss.aborted, false, 'offline alone must leave a healthy peer connected');
    if (end === 'online') view.dispatchEvent(new Event('online'));
    if (end === 'logout') lifetime.abort();
    peer.iceConnectionState = 'disconnected';
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
    assert.equal(loss.aborted, end === 'expired', end);
    if (end !== 'expired') {
      t.mock.timers.tick(end === 'partial' ? 2999 : 7999);
      assert.equal(loss.aborted, false, end);
      t.mock.timers.tick(1);
      assert.equal(loss.aborted, end !== 'logout', end);
    }
    lifetime.abort();
  }
});

test('going offline during initial ICE gathering does not retire the first connection', async t => {
  const {watchNetworkHandoff} = await import('../static/browser-runner-follow.ts');
  t.mock.timers.enable({apis: ['setTimeout']});
  const view = Object.assign(new EventTarget(), {document: Object.assign(new EventTarget(), {hidden: false})});
  const lifetime = new AbortController();
  const peer = Object.assign(new EventTarget(), {connectionState: 'new' as RTCPeerConnectionState,
    iceConnectionState: 'new' as RTCIceConnectionState});
  const loss = watchNetworkHandoff(peer, lifetime.signal, view);
  view.dispatchEvent(new Event('offline'));
  t.mock.timers.tick(8000);
  assert.equal(loss.aborted, false);
  peer.connectionState = 'connecting';
  peer.iceConnectionState = 'checking';
  view.dispatchEvent(new Event('offline'));
  t.mock.timers.tick(8000);
  assert.equal(loss.aborted, false);
  view.dispatchEvent(new Event('online'));
  peer.connectionState = 'connected';
  peer.iceConnectionState = 'connected';
  peer.dispatchEvent(new Event('iceconnectionstatechange'));
  t.mock.timers.tick(8000);
  assert.equal(loss.aborted, false);
  lifetime.abort();
});
