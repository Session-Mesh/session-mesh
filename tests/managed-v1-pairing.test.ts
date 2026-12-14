// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createHash, X509Certificate} from 'node:crypto';
import {test} from 'node:test';
import {createSelfSignedCertificate, HashAlgorithm, NamedCurveAlgorithm, SignatureAlgorithm,
  type RTCPeerConnection} from 'werift';
import {completeManagedV1Pairing} from '../backend/readonly-runner/managed-v1-pairing.ts';
import type {LocalPairingDecision} from '../backend/readonly-runner/local-pairing-provider.ts';
import {encodeApprovalInput, encodeAttestationInput, encodePairingReadyFrame,
  encodeSignedEnvelope} from '../static/local-pairing-v1.ts';

const generated = await createSelfSignedCertificate({hash: HashAlgorithm.sha256_4,
  signature: SignatureAlgorithm.ecdsa_3}, NamedCurveAlgorithm.secp256r1_23);
const certificate = new X509Certificate(generated.certPem);
const browser = createHash('sha256').update(certificate.raw).digest();
const bytes = (value: number) => Uint8Array.from({length: 32}, () => value);
const nonce = bytes(1), runner = bytes(2), challenge = bytes(3), publicKey = bytes(4);
const scope = {account: 'account', registration: 'registration', runner: 'runner'};
const approval = encodeSignedEnvelope('pairing_approval_v1', encodeApprovalInput({runnerPublicKey: publicKey,
  ...scope, browserFingerprint: browser, pairingChallenge: challenge, issued: 1, expiry: 100}), new Uint8Array(64));
const attestation = encodeSignedEnvelope('pairing_attestation_v1', encodeAttestationInput({
  approvalInputSha256: bytes(5), attemptNonce: nonce, runnerFingerprint: runner,
  browserFingerprint: browser, offerSha256: bytes(6), answerSha256: bytes(7)}), new Uint8Array(64));

class Channel {
  readyState = 'open';
  onmessage: ((event: {data: unknown}) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { this.readyState = 'closed'; this.onclose?.(); }
  receive(value: string) { this.onmessage?.({data: value}); }
}

function fixture() {
  const channel = new Channel();
  let closed = false, attested = false;
  const peer = {sctpTransport: {dtlsTransport: {state: 'connected',
    dtls: {remoteCertificate: certificate.raw}}}, close: async () => { closed = true; }} as unknown as
      Pick<RTCPeerConnection, 'sctpTransport' | 'close'>;
  const decision: LocalPairingDecision = {mode: 'new', ...scope, runnerPublicKey: publicKey,
    browserFingerprint: browser, browserCertificateExpiresMs: certificate.validToDate.getTime(),
    approvalEnvelope: approval, operatorConfirmed: true, attest: async () => {
      attested = true; return attestation;
    }};
  return {channel, peer, decision, get closed() { return closed; }, get attested() { return attested; }};
}

function pairing(f: ReturnType<typeof fixture>, overrides: Record<string, unknown> = {}) {
  return {scope, peer: f.peer, decision: f.decision, channel: f.channel,
    attemptNonce: nonce, runnerFingerprint: runner, offerSdp: 'offer', answerSdp: 'answer', ...overrides};
}

test('selected approval, connected certificate and ready permit handoff', async () => {
  const f = fixture();
  const pending = completeManagedV1Pairing(pairing(f));
  for (let n = 0; f.channel.sent.length < 2 && n < 100; n++)
    await new Promise(resolve => setTimeout(resolve, 1));
  assert.deepEqual(f.channel.sent, [approval, attestation]);
  f.channel.receive(encodePairingReadyFrame(nonce));
  const ready = await pending;
  assert.equal(f.closed, false);
  assert.equal(f.channel.readyState, 'open');
  ready.handoff(() => {});
});

test('wrong selected scope or consent fails before attestation and closes both transports', async () => {
  for (const overrides of [{scope: {...scope, runner: 'other'}},
    {decision: {...fixture().decision, operatorConfirmed: undefined}}]) {
    const f = fixture();
    await assert.rejects(completeManagedV1Pairing(pairing(f, overrides)), /pairing_scope_invalid/);
    assert.equal(f.attested, false);
    assert.equal(f.closed, true);
    assert.equal(f.channel.readyState, 'closed');
  }
});

test('wrong peer pin or expiry fails closed before proof', async () => {
  for (const overrides of [{decision: {...fixture().decision, browserFingerprint: bytes(9)}},
    {decision: {...fixture().decision, browserCertificateExpiresMs: certificate.validToDate.getTime() + 1}}]) {
    const f = fixture();
    await assert.rejects(completeManagedV1Pairing(pairing(f, overrides)), /pairing_peer_certificate_invalid/);
    assert.deepEqual(f.channel.sent, []);
    assert.equal(f.closed, true);
    assert.equal(f.channel.readyState, 'closed');
  }
});

test('invalid ready after proof closes the peer and channel', async () => {
  const f = fixture();
  const pending = completeManagedV1Pairing(pairing(f));
  for (let n = 0; f.channel.sent.length < 2 && n < 100; n++)
    await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(f.channel.sent.length, 2);
  f.channel.receive(encodePairingReadyFrame(bytes(9)));
  await assert.rejects(pending, /pairing_ready_invalid/);
  assert.equal(f.closed, true);
  assert.equal(f.channel.readyState, 'closed');
});
