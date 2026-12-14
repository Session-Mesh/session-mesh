// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ManagedV1ConsentGate, type PreConsentAttempt} from '../backend/readonly-runner/managed-v1-consent.ts';
import type {ManagedV1Console} from '../backend/readonly-runner/managed-v1-console.ts';

const bytes = (value: number) => new Uint8Array(32).fill(value);
const attempt: PreConsentAttempt = {account: 'account', registration: 'registration', runner: 'runner',
  selection: 'selection', answerSdp: 'answer with fingerprint A', attemptNonce: bytes(1),
  pairingChallenge: bytes(2), browserFingerprint: bytes(3)};

function fixture() {
  let closed = false, approved = true, now = 1000, confirmationCount = 0;
  const controller = new AbortController();
  const console = {get closed() { return closed; }, confirm: async () => {
    confirmationCount++; return approved;
  }} as unknown as ManagedV1Console;
  const gate = new ManagedV1ConsentGate(console, controller.signal, () => now, () => 1);
  const request = {account: attempt.account, registration: attempt.registration, runner: attempt.runner,
    browserFingerprint: bytes(3), pairingChallenge: bytes(2), expiresAtSeconds: 100};
  return {gate, request, controller, close: () => { closed = true; },
    deny: () => { approved = false; }, expire: () => { now += 60_000; },
    get confirmations() { return confirmationCount; }};
}

test('one approved SDP answer and attempt consume consent exactly once', async () => {
  const f = fixture();
  await f.gate.approveBeforeTransport(attempt);
  assert.equal(f.confirmations, 1);
  assert.equal(f.gate.consume(f.request, attempt.selection, attempt.answerSdp, attempt.attemptNonce), true);
  assert.equal(f.gate.consume(f.request, attempt.selection, attempt.answerSdp, attempt.attemptNonce), false);
});

test('substituted answer, selection, nonce, pin or scope cannot reuse a ticket', async () => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => boolean]> = [
    ['answer', f => f.gate.consume(f.request, attempt.selection, 'replacement answer', attempt.attemptNonce)],
    ['selection', f => f.gate.consume(f.request, 'replacement selection', attempt.answerSdp, attempt.attemptNonce)],
    ['nonce', f => f.gate.consume(f.request, attempt.selection, attempt.answerSdp, bytes(4))],
    ['pin', f => f.gate.consume({...f.request, browserFingerprint: bytes(4)},
      attempt.selection, attempt.answerSdp, attempt.attemptNonce)],
    ['scope', f => f.gate.consume({...f.request, runner: 'other'},
      attempt.selection, attempt.answerSdp, attempt.attemptNonce)],
  ];
  for (const [name, consume] of cases) {
    const f = fixture(); await f.gate.approveBeforeTransport(attempt);
    assert.equal(consume(f), false, name);
    assert.equal(f.gate.consume(f.request, attempt.selection, attempt.answerSdp, attempt.attemptNonce), false,
      `${name} failure still consumes the ticket`);
  }
});

test('console close, abort and expiry invalidate approved ticket before DTLS', async () => {
  for (const invalidation of ['close', 'abort', 'expire'] as const) {
    const f = fixture(); await f.gate.approveBeforeTransport(attempt);
    if (invalidation === 'close') f.close();
    if (invalidation === 'abort') f.controller.abort();
    if (invalidation === 'expire') f.expire();
    assert.equal(f.gate.consume(f.request, attempt.selection, attempt.answerSdp, attempt.attemptNonce), false,
      invalidation);
  }
});

test('denial and closed console never stage a pretransport ticket', async () => {
  const denied = fixture(); denied.deny();
  await assert.rejects(denied.gate.approveBeforeTransport(attempt), /pairing_denied/);
  assert.equal(denied.gate.consume(denied.request, attempt.selection, attempt.answerSdp,
    attempt.attemptNonce), false);
  const closed = fixture(); closed.close();
  await assert.rejects(closed.gate.approveBeforeTransport(attempt), /pairing_consent_invalid/);
});

test('operator sees a snapshot; mutation during the prompt cannot approve substituted bytes or SDP', async () => {
  let release!: (value: boolean) => void;
  let displayed: {browserFingerprint: Uint8Array; pairingChallenge: Uint8Array;
    attemptNonce?: Uint8Array} | undefined;
  const console = {closed: false, confirm: (request: typeof displayed) => {
    displayed = request;
    return new Promise<boolean>(resolve => { release = resolve; });
  }} as unknown as ManagedV1Console;
  const gate = new ManagedV1ConsentGate(console, new AbortController().signal, () => 1000, () => 1);
  const mutable = {...attempt, attemptNonce: bytes(1), pairingChallenge: bytes(2),
    browserFingerprint: bytes(3)};
  const pending = gate.approveBeforeTransport(mutable);
  assert.deepEqual(displayed?.browserFingerprint, bytes(3));
  mutable.browserFingerprint.fill(9);
  mutable.pairingChallenge.fill(9);
  mutable.attemptNonce.fill(9);
  mutable.answerSdp = 'substituted answer';
  mutable.selection = 'substituted selection';
  assert.deepEqual(displayed?.browserFingerprint, bytes(3));
  assert.deepEqual(displayed?.pairingChallenge, bytes(2));
  assert.deepEqual(displayed?.attemptNonce, bytes(1));
  release(true); await pending;
  const substituted = {...attempt, browserFingerprint: bytes(9), pairingChallenge: bytes(9),
    answerSdp: 'substituted answer', selection: 'substituted selection'};
  assert.equal(gate.consume({...substituted, expiresAtSeconds: 100}, substituted.selection,
    substituted.answerSdp, bytes(9)), false);
});
