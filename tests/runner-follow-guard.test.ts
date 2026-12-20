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

test('tab resume is single use and bound to the exact approval and fresh session identity', async () => {
  const {makeResumeHint, saveResumeHint, takeResumeHint, resumeRegistration, sameResumeApproval,
    resumeTerminal} = await import('../static/runner-resume.ts');
  const target = {name: 'terminal-example', created: 123.00025};
  const row = {runnerId: 'test-runner', registrationId: 'test-registration'};
  const hint = await makeResumeHint(row, 'account-example', 'approval-example', target);
  let raw: string | null = null;
  const store = {getItem: () => raw, setItem: (_: string, value: string) => { raw = value; }, removeItem: () => { raw = null; }};
  saveResumeHint(store, hint);
  for (const value of [...Object.values(target), ...Object.values(row), 'account-example', 'approval-example'])
    assert.equal(String(raw).includes(String(value)), false);
  assert.deepEqual(takeResumeHint(store), hint);
  assert.equal(takeResumeHint(store), null);
  const other = {...row, registrationId: 'different'};
  assert.equal(await resumeRegistration(hint, [other, row]), row);
  assert.equal(await resumeRegistration(hint, [other]), undefined);
  assert.equal(await resumeRegistration(hint, [row, row]), undefined);
  assert.equal(await sameResumeApproval(hint, row, 'account-example', 'approval-example'), true);
  assert.equal(await sameResumeApproval(hint, row, 'other', 'approval-example'), false);
  assert.equal(await sameResumeApproval(hint, row, 'account-example', 'replaced'), false);
  assert.equal(await sameResumeApproval(hint, other, 'account-example', 'approval-example'), false);
  const fresh = {...target, created: 123.00026};
  assert.equal(await resumeTerminal(hint, [fresh]), undefined);
  assert.deepEqual(await resumeTerminal(hint, [fresh, target]), target);
  saveResumeHint(store, {...hint, until: Date.now() - 1});
  assert.equal(takeResumeHint(store), null);
});
