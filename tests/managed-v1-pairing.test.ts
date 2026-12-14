// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createHash, X509Certificate} from 'node:crypto';
import {test} from 'node:test';
import {createSelfSignedCertificate, HashAlgorithm, NamedCurveAlgorithm, SignatureAlgorithm,
  type RTCDataChannel, type RTCPeerConnection} from 'werift';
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
const answerSdp = [
  'v=0', 'o=- 42 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'a=extmap-allow-mixed', 'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefghijklmnopqrstuvwx', 'a=ice-options:trickle',
  `a=fingerprint:sha-256 ${browser.toString('hex').match(/../g)!.join(':')}`,
  'a=setup:active', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144',
].join('\r\n') + '\r\n';
const approval = encodeSignedEnvelope('pairing_approval_v1', encodeApprovalInput({runnerPublicKey: publicKey,
  ...scope, browserFingerprint: browser, pairingChallenge: challenge, issued: 1, expiry: 100}), new Uint8Array(64));
const attestation = encodeSignedEnvelope('pairing_attestation_v1', encodeAttestationInput({
  approvalInputSha256: bytes(5), attemptNonce: nonce, runnerFingerprint: runner,
  browserFingerprint: browser, offerSha256: bytes(6), answerSha256: bytes(7)}), new Uint8Array(64));

class Channel {
  sctp!: RTCDataChannel['sctp'];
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
  const sctpTransport = {dtlsTransport: {state: 'connected', dtls: {remoteCertificate: certificate.raw}}};
  const peer = {sctpTransport, currentRemoteDescription: {type: 'answer', sdp: answerSdp},
    close: async () => { closed = true; }} as unknown as
      Pick<RTCPeerConnection, 'sctpTransport' | 'currentRemoteDescription' | 'close'>;
  channel.sctp = sctpTransport as RTCDataChannel['sctp'];
  const decision: LocalPairingDecision = {mode: 'new', ...scope, runnerPublicKey: publicKey,
    browserFingerprint: browser, browserCertificateExpiresMs: certificate.validToDate.getTime(),
    approvalEnvelope: approval, operatorConfirmed: true, attest: async () => {
      attested = true; return attestation;
    }};
  return {channel, peer, decision, get closed() { return closed; }, get attested() { return attested; }};
}

function pairing(f: ReturnType<typeof fixture>, overrides: Record<string, unknown> = {}) {
  return {scope, peer: f.peer, decision: f.decision, channel: f.channel,
    attemptNonce: nonce, runnerFingerprint: runner, offerSdp: 'offer', answerSdp, ...overrides} as
      Parameters<typeof completeManagedV1Pairing>[0];
}

test('selected approval, connected certificate and ready permit handoff', async () => {
  const f = fixture();
  // Werift mutates currentRemoteDescription when candidates arrive after the answer.
  Object.assign(f.peer, {currentRemoteDescription: {type: 'answer', sdp: answerSdp.replace(
    'a=setup:active', 'a=candidate:1 1 UDP 2113937151 192.0.2.1 40000 typ host\r\na=end-of-candidates\r\na=setup:active')}});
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

test('equivalent Werift SDP reorder and optional extmap preserve the approved identity', async () => {
  const f = fixture();
  const approved = answerSdp.replace('a=extmap-allow-mixed\r\n', '').replace(
    'a=ice-ufrag:abcd', 'a=mid:0\r\na=ice-ufrag:abcd').replace(
    'a=setup:active\r\na=mid:0', 'a=setup:active');
  Object.assign(f.peer, {currentRemoteDescription: {type: 'answer', sdp: answerSdp}});
  const pending = completeManagedV1Pairing(pairing(f, {answerSdp: approved}));
  for (let n = 0; f.channel.sent.length < 2 && n < 100; n++)
    await new Promise(resolve => setTimeout(resolve, 1));
  f.channel.receive(encodePairingReadyFrame(nonce));
  await pending;
  assert.equal(f.closed, false);
  assert.deepEqual(f.channel.sent, [approval, attestation]);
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

test('answer must be the current description of the selected data channel', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => Object.assign(f.channel, {sctp: {}}),
    (f: ReturnType<typeof fixture>) => Object.assign(f.peer, {currentRemoteDescription: null}),
    (f: ReturnType<typeof fixture>) => Object.assign(f.peer,
      {currentRemoteDescription: {type: 'answer', sdp: answerSdp.replace('abcd', 'wxyz')}}),
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(completeManagedV1Pairing(pairing(f)), /pairing_answer_invalid/);
    assert.deepEqual(f.channel.sent, []);
    assert.equal(f.closed, true);
  }
});

test('answer pin and approval expiry must match the observed certificate', async () => {
  const mismatched = answerSdp.replace(browser.toString('hex').match(/../g)!.join(':'),
    Buffer.from(bytes(9)).toString('hex').match(/../g)!.join(':'));
  for (const overrides of [
    {peerChange: (f: ReturnType<typeof fixture>) => Object.assign(f.peer,
      {currentRemoteDescription: {type: 'answer', sdp: mismatched}}), answerSdp: mismatched},
    {decisionChange: (f: ReturnType<typeof fixture>) => {
      const late = encodeSignedEnvelope('pairing_approval_v1', encodeApprovalInput({
        runnerPublicKey: publicKey, ...scope, browserFingerprint: browser,
        pairingChallenge: challenge, issued: 1,
        expiry: Math.floor(certificate.validToDate.getTime() / 1000) + 1}), new Uint8Array(64));
      return {...f.decision, approvalEnvelope: late};
    }},
  ]) {
    const f = fixture(); overrides.peerChange?.(f);
    await assert.rejects(completeManagedV1Pairing(pairing(f, {
      ...(overrides.answerSdp ? {answerSdp: overrides.answerSdp} : {}),
      ...(overrides.decisionChange ? {decision: overrides.decisionChange(f)} : {}),
    })), /pairing_answer_invalid/);
    assert.deepEqual(f.channel.sent, []);
    assert.equal(f.closed, true);
  }
});
