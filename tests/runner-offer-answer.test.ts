// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {answerPinnedRunnerOffer, withoutIceCandidates} from '../static/runner-offer-answer.ts';

const pin = Array(32).fill('AB').join(':');
const otherPin = Array(32).fill('CD').join(':');
const offer = {type: 'offer', sdp: `v=0\r\na=fingerprint:sha-256 ${pin}\r\n`} as const;

test('runner offer must match an independent SHA-256 pin before peer mutation', async () => {
  let mutated = false;
  const peer = {setRemoteDescription: () => { mutated = true; }} as unknown as RTCPeerConnection;
  for (const [description, expected] of [
    [offer, otherPin],
    [{type: 'offer', sdp: 'v=0\r\n'}, pin],
    [{type: 'offer', sdp: `${offer.sdp}a=fingerprint:sha-256 ${otherPin}\r\n`}, pin],
    [{type: 'offer', sdp: `${offer.sdp}a=candidate:1 1 udp 1 127.0.0.1 1234 typ host\r\n`}, pin],
  ] as const) {
    await assert.rejects(answerPinnedRunnerOffer(peer, description, expected));
    assert.equal(mutated, false);
  }
});

test('SDP candidate stripping leaves the fingerprint and media description intact', () => {
  const input = `${offer.sdp}a=mid:0\r\na=candidate:1 1 udp 1 127.0.0.1 1234 typ host\r\na=end-of-candidates\r\n`;
  assert.equal(withoutIceCandidates(input), `${offer.sdp}a=mid:0\r\n`);
});
