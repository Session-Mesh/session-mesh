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
