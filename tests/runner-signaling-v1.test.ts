// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {candidateToSignal, descriptionToSdp, localCandidateToSignal, parseSignalMessage, localAnswerToDescription, sdpToDescription, signalToCandidate} from
  '../static/runner-signaling-v1.ts';

const pin = Array(32).fill('ab').join(':');
const browserAnswer = [
  'v=0', 'o=- 42 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'a=extmap-allow-mixed', 'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefghijklmnopqrstuvwx', 'a=ice-options:trickle',
  `a=fingerprint:sha-256 ${pin}`, 'a=setup:active', 'a=mid:0',
  'a=sctp-port:5000', 'a=max-message-size:262144',
].join('\r\n') + '\r\n';
const nativeOffer = [
  'v=0', 'o=rtc 42 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'a=msid-semantic:WMS *', 'a=ice-options:ice2,trickle', `a=fingerprint:sha-256 ${pin}`,
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=mid:0', 'a=sendrecv', 'a=sctp-port:5000', 'a=max-message-size:262144',
  'a=setup:actpass', 'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefghijklmnopqrstuvwx',
].join('\r\n') + '\r\n';

test('closed v1 description round-trips the browser answer and runner offer', () => {
  for (const [role, sdp] of [['answer', browserAnswer], ['offer', nativeOffer]] as const) {
    const message = sdpToDescription(role, sdp);
    assert.deepEqual(descriptionToSdp(message), {type: role, sdp});
    assert.deepEqual(parseSignalMessage(message), message);
    assert.equal(JSON.stringify(message).includes('terminal-output'), false);
  }
});

test('answer alone carries a canonical local pairing nonce and optional challenge', () => {
  const nonce = Buffer.alloc(32, 1).toString('base64url');
  const challenge = Buffer.alloc(32, 2).toString('base64url');
  const answer = sdpToDescription('answer', browserAnswer,
    {attempt_nonce: nonce, pairing_challenge: challenge});
  assert.equal(answer.kind, 'description');
  if (answer.kind !== 'description') return;
  assert.deepEqual(answer.pairing_v1, {attempt_nonce: nonce, pairing_challenge: challenge});
  assert.deepEqual(descriptionToSdp(answer), {type: 'answer', sdp: browserAnswer});
  assert.deepEqual(parseSignalMessage(answer), answer);
  assert.throws(() => sdpToDescription('offer', nativeOffer, {attempt_nonce: nonce}), TypeError);
  for (const bad of [nonce.slice(0, -1), nonce.slice(0, -1) + 'B', nonce + 'x'])
    assert.throws(() => sdpToDescription('answer', browserAnswer, {attempt_nonce: bad}), TypeError);
  assert.throws(() => parseSignalMessage({...answer,
    pairing_v1: {attempt_nonce: nonce, pairing_challenge: challenge, extra: true}}), TypeError);
});

test('candidate conversion carries host and server-reflexive ICE separately', () => {
  for (const line of [
    'candidate:123 1 udp 2113937151 01234567-89ab-cdef-0123-456789abcdef.local 12345 typ host generation 0 ufrag abcd network-cost 999',
    'candidate:2 1 UDP 1678769919 203.0.113.1 40000 typ srflx raddr 0.0.0.0 rport 0',
    'candidate:3 1 udp 2113937151 2001:db8::1 12345 typ host',
  ]) {
    const message = candidateToSignal({candidate: line, sdpMid: '0'});
    assert.equal(message.kind, 'candidate');
    assert.equal(signalToCandidate(message).candidate, line);
  }
});

test('unsupported local ICE candidates are skipped only after full candidate validation', () => {
  const withNetworkId = localCandidateToSignal({candidate:
    'candidate:1 1 udp 2113937151 192.0.2.10 54321 typ host generation 0 ufrag abcd network-id 1'});
  assert.equal(withNetworkId?.kind, 'candidate');
  assert.equal(JSON.stringify(withNetworkId).includes('network-id'), false);
  for (const suffix of ['network-id 65536', 'network-id 1 network-id 2'])
    assert.throws(() => localCandidateToSignal({candidate:
      `candidate:1 1 udp 2113937151 192.0.2.10 54321 typ host ${suffix}`}));
  for (const candidate of [
    'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ relay',
    'candidate:2 1 udp 2122260223 192.0.2.1 5000 typ relay raddr 192.0.2.2',
    'candidate:3 1 udp 2122260223 192.0.2.1 5000 typ relay rport 5001',
    'candidate:4 1 tcp 2122260223 192.0.2.1 9 typ host tcptype passive',
  ]) assert.equal(localCandidateToSignal({candidate}), null);
  assert.throws(() => localCandidateToSignal({candidate: 'candidate:5 1 udp 2122260223 not-an-ip 5000 typ relay'}));
  assert.throws(() => localCandidateToSignal({candidate: 'candidate:6 1 udp 2122260223 192.0.2.1 99999 typ relay'}));
  assert.throws(() => localCandidateToSignal({candidate: 'candidate:7 1 udp 2122260223 192.0.2.1 5000 typ relay invalid value'}));
  assert.throws(() => localCandidateToSignal({candidate: 'candidate:8 1 udp 2122260223 192.0.2.1 5000 typ relay tcptype passive'}));
});

test('unsupported SDP, unknown fields, wrong role, embedded ICE and malformed candidates fail closed', () => {
  for (const [role, sdp] of [
    ['answer', browserAnswer.replace('a=setup:active', 'a=setup:actpass')],
    ['answer', browserAnswer + 'a=candidate:123 1 udp 2113937151 192.0.2.1 12345 typ host\r\n'],
    ['answer', browserAnswer.replace('a=mid:0', 'a=mid:1')],
    ['offer', nativeOffer.replace('a=ice-pwd:abcdefghijklmnopqrstuvwx', 'a=ice-pwd:bad')],
  ] as const) assert.throws(() => sdpToDescription(role, sdp), TypeError);
  assert.throws(() => parseSignalMessage({version: 1, kind: 'end', payload: 'terminal'}), TypeError);
  assert.throws(() => parseSignalMessage({version: 2, kind: 'end'}), TypeError);
  assert.throws(() => parseSignalMessage({version: 1, kind: 'candidate', candidate: {
    foundation: '1', transport: 'udp', priority: 1, address: '224.0.0.1', port: 1234,
  }}), TypeError);
  assert.throws(() => candidateToSignal({candidate:
    'candidate:1 1 udp 2113937151 192.0.2.1 12345 typ relay'}), TypeError);
});

test('Firefox answers use the existing wire profile without changing ICE or DTLS identity', () => {
  const origin = 'o=mozilla...THIS_IS_SDPARTA-99.0 42 2 IN IP4 0.0.0.0';
  const ff = browserAnswer.replace('o=- 42 2 IN IP4 127.0.0.1', origin)
    .replace('t=0 0', 't=0 0\r\na=sendrecv')
    .replace('a=ice-ufrag:', 'a=sendrecv\r\na=extmap-allow-mixed\r\na=ice-ufrag:')
    .replace('262144', '1073741823');
  assert.throws(() => sdpToDescription('answer', ff), TypeError);
  const expected = browserAnswer.replace('a=ice-ufrag:', 'a=sendrecv\r\na=ice-ufrag:');
  assert.equal(descriptionToSdp(localAnswerToDescription(ff)).sdp, expected);
  for (const bad of [ff.replace('mozilla','unknown'),ff.replace('1073741823','123'),
    ff.replace('a=mid:0','a=mid:0\r\na=unknown:1'),ff.replace('a=sendrecv','a=sendrecv\r\na=sendrecv')])
    assert.throws(() => localAnswerToDescription(bad), TypeError);
  assert.throws(() => sdpToDescription('offer', nativeOffer.replace('o=rtc 42 2 IN IP4 127.0.0.1', origin)), TypeError);
});

test('renewal waits for a runner offer and passes the first batch through exactly once', async () => {
  const {awaitRenewalOffer} = await import('../static/browser-renewal-follow.ts');
  const batch = [{sequence: 0, message: sdpToDescription('offer', nativeOffer)},
    {sequence: 1, message: {kind: 'end'}}];
  const signal = new AbortController().signal;
  const calls: number[] = [];
  const submit = async () => {};
  const buffered = await awaitRenewalOffer({submit, async receive(after) {
    calls.push(after);
    return calls.length === 2 ? batch : [];
  }}, signal);
  assert.equal(await buffered.receive(-1, signal), batch);
  await assert.rejects(buffered.receive(-1, signal), /runner_signal_sequence/);
  assert.deepEqual(await buffered.receive(1, signal), []);
  assert.deepEqual(calls, [-1, -1, 1]);
  await assert.rejects(awaitRenewalOffer({submit, receive: async () => [
    {sequence: 0, message: sdpToDescription('answer', browserAnswer)}]}, signal), /runner_offer_missing/);
  await assert.rejects(awaitRenewalOffer({submit, receive: async () => batch}, AbortSignal.abort()), /abort/i);
});
