// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isUnfinishedChoice, selectManagedV1Session} from '../backend/readonly-runner/managed-v1-selection.ts';
import {sendProofAndAwaitReady} from '../backend/readonly-runner/managed-v1-proof.ts';
import {encodeApprovalInput, encodeAttestationInput, encodePairingReadyFrame,
  encodeSignedEnvelope} from '../static/local-pairing-v1.ts';
import type {LocalPairingDecision} from '../backend/readonly-runner/local-pairing-provider.ts';

const bytes = (value: number) => Uint8Array.from({length: 32}, () => value);
const nonce = bytes(1), browser = bytes(2), runner = bytes(3), challenge = bytes(4), publicKey = bytes(5);
const approval = encodeSignedEnvelope('pairing_approval_v1', encodeApprovalInput({runnerPublicKey: publicKey,
  account: 'account', registration: 'registration', runner: 'runner', browserFingerprint: browser,
  pairingChallenge: challenge, issued: 1, expiry: 100}), new Uint8Array(64));
const attestation = encodeSignedEnvelope('pairing_attestation_v1', encodeAttestationInput({
  approvalInputSha256: bytes(6), attemptNonce: nonce, runnerFingerprint: runner,
  browserFingerprint: browser, offerSha256: bytes(7), answerSha256: bytes(8)}), new Uint8Array(64));

function decision(mode: 'new' | 'existing'): LocalPairingDecision {
  return {mode, account: 'account', registration: 'registration', runner: 'runner',
    runnerPublicKey: publicKey, browserFingerprint: browser, browserCertificateExpiresMs: 100_000,
    approvalEnvelope: approval, attest: async request => {
      assert.deepEqual(request.attemptNonce, nonce);
      assert.deepEqual(request.runnerFingerprint, runner);
      assert.equal(request.approvalEnvelope, approval);
      assert.equal(request.offerSha256.length, 32);
      assert.equal(request.answerSha256.length, 32);
      return attestation;
    }};
}

class Channel {
  readyState = 'open';
  onmessage: ((event: {data: unknown}) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { this.readyState = 'closed'; this.onclose?.(); }
  receive(value: unknown) { this.onmessage?.({data: value}); }
}

async function waitForSent(channel: Channel, count: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (channel.sent.length < count && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(channel.sent.length, count);
}

test('new pairing sends signed approval then attestation and waits for exact ready', async () => {
  const channel = new Channel();
  const mutableNonce = Uint8Array.from(nonce);
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: mutableNonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
  mutableNonce.fill(9);
  await waitForSent(channel, 2);
  assert.deepEqual(channel.sent, [approval, attestation]);
  channel.receive(encodePairingReadyFrame(nonce));
  await pending;
  assert.equal(channel.readyState, 'open');
  channel.receive(encodePairingReadyFrame(nonce));
  assert.equal(channel.readyState, 'closed');
});

test('retained approval sends attestation alone; wrong ready and timeout fail closed', async () => {
  const channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('existing'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
  await waitForSent(channel, 1);
  assert.deepEqual(channel.sent, [attestation]);
  channel.receive(encodePairingReadyFrame(bytes(9)));
  await assert.rejects(pending, /pairing_ready_invalid/);
  assert.equal(channel.readyState, 'closed');

  const timed = new Channel();
  await assert.rejects(sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel: timed, timeoutMs: 5}),
  /pairing_proof_timeout/);
  assert.equal(timed.readyState, 'closed');
});

test('a ready before proof send or cancellation never opens inventory', async () => {
  const early = new Channel();
  early.send = value => { early.sent.push(value); early.receive(encodePairingReadyFrame(nonce)); };
  await assert.rejects(sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel: early}), /pairing_ready_invalid/);
  assert.equal(early.readyState, 'closed');

  const aborted = new AbortController(), channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel, signal: aborted.signal});
  await waitForSent(channel, 2);
  aborted.abort();
  await assert.rejects(pending, /pairing_proof_cancelled/);
  assert.equal(channel.readyState, 'closed');
});

test('a stalled local attestation consumes the same bounded proof deadline', async () => {
  const channel = new Channel();
  const stalled = {...decision('new'), attest: async () => new Promise<string>(() => {})};
  await assert.rejects(sendProofAndAwaitReady({decision: stalled, attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel, timeoutMs: 5}),
  /pairing_proof_timeout/);
  assert.deepEqual(channel.sent, []);
  assert.equal(channel.readyState, 'closed');
});

test('duplicate ready frames in the same turn close without opening inventory', async () => {
  const channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
  await waitForSent(channel, 2);
  channel.receive(encodePairingReadyFrame(nonce));
  channel.receive(encodePairingReadyFrame(nonce));
  await assert.rejects(pending, /pairing_ready_invalid/);
  assert.equal(channel.readyState, 'closed');
});

test('post-ready handoff preserves ordinary frames but rejects a duplicate ready', async () => {
  const channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
  await waitForSent(channel, 2);
  channel.receive(encodePairingReadyFrame(nonce));
  const handoff = await pending;
  const selection = JSON.stringify({v: 2, t: 'selection', key: 'one'});
  channel.receive(selection);
  assert.equal(channel.readyState, 'open');
  const received: unknown[] = [];
  handoff.handoff(event => received.push(event.data));
  assert.deepEqual(received, [selection]);
  channel.receive(JSON.stringify({v: 2, t: 'selection', key: 'two'}));
  assert.equal(received.length, 2);
  assert.equal(channel.readyState, 'open');
  channel.receive(encodePairingReadyFrame(nonce));
  assert.equal(received.length, 2);
  assert.equal(channel.readyState, 'closed');
});

test('post-ready buffer is bounded and closes on excess frames', async () => {
  const channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
  await waitForSent(channel, 2);
  channel.receive(encodePairingReadyFrame(nonce));
  await pending;
  for (let index = 0; index < 5; index++) channel.receive(JSON.stringify({v: 2, index}));
  assert.equal(channel.readyState, 'closed');
});

test('a buffered frame rejected during handoff closes the channel', async () => {
  const channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
  await waitForSent(channel, 2);
  channel.receive(encodePairingReadyFrame(nonce));
  const handoff = await pending;
  channel.receive('{invalid');
  assert.throws(() => handoff.handoff(event => JSON.parse(event.data as string)), SyntaxError);
  assert.equal(channel.readyState, 'closed');
});

test('abort after ready but before handoff closes and refuses the channel', async () => {
  const abort = new AbortController(), channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel, signal: abort.signal});
  await waitForSent(channel, 2);
  channel.receive(encodePairingReadyFrame(nonce));
  const handoff = await pending;
  abort.abort();
  assert.equal(channel.readyState, 'closed');
  assert.throws(() => handoff.handoff(() => {}), /pairing_handoff_invalid/);
});

test('abort remains active after handoff and closes an output-only channel', async () => {
  const abort = new AbortController(), channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel, signal: abort.signal});
  await waitForSent(channel, 2);
  channel.receive(encodePairingReadyFrame(nonce));
  const handoff = await pending;
  handoff.handoff(() => {});
  assert.equal(channel.readyState, 'open');
  abort.abort();
  assert.equal(channel.readyState, 'closed');
});

test('a later frame rejected by the next protocol closes the channel', async () => {
  const channel = new Channel();
  const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
    runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
  await waitForSent(channel, 2);
  channel.receive(encodePairingReadyFrame(nonce));
  const handoff = await pending;
  handoff.handoff(event => JSON.parse(event.data as string));
  channel.receive('{invalid');
  assert.equal(channel.readyState, 'closed');
});

test('the proof guard cannot turn a protocol failure into an abandoned choice', async () => {
  for (const bad of [encodePairingReadyFrame(nonce), new Uint8Array(1), 'a'.repeat(65_537)]) {
    const channel = Object.assign(new Channel(), {
      addEventListener(_type: 'close', listener: () => void) { this.onclose = listener; },
      removeEventListener(_type: 'close', listener: () => void) {
        if (this.onclose === listener) this.onclose = null;
      },
    });
    const pending = sendProofAndAwaitReady({decision: decision('new'), attemptNonce: nonce,
      runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', channel});
    await waitForSent(channel, 2);
    channel.receive(encodePairingReadyFrame(nonce));
    const choice = selectManagedV1Session(channel, await pending, [{name: 'one', created: 12}]);
    channel.receive(bad);
    await assert.rejects(choice, e => e instanceof Error && !isUnfinishedChoice(e));
    assert.equal(channel.readyState, 'closed');
  }
});
