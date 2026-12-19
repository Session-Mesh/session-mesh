// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {encodeApprovalInput, encodeSignedEnvelope} from '../static/local-pairing-v1.ts';
import {approvalDigest, parseRenewal} from '../static/browser-renewal-v1.ts';
import {parseSignalMessage} from '../static/runner-signaling-v1.ts';

const binding = {id: 'A'.repeat(43), approval_sha256: Buffer.alloc(32, 1).toString('base64url')};
const req = {kind: 'browser_renewal_request_v1', ...binding} as const;
const reply = {kind: 'browser_renewal_challenge_v1', ...binding,
  pairing_challenge: Buffer.alloc(32, 2).toString('base64url')} as const;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

test('renewal messages are separate from v1 signaling and bound to direction and selection', () => {
  for (const msg of [req, reply]) {
    assert.deepEqual(parseRenewal(encode(msg), msg.kind, binding), msg);
    assert.throws(() => parseSignalMessage(msg));
    assert.throws(() => parseRenewal(encode(msg), msg === req ? reply.kind : req.kind, binding));
    for (const wrong of [{id: 'B'.repeat(43)}, {approval_sha256: 'A'.repeat(43)}])
      assert.throws(() => parseRenewal(encode(msg), msg.kind, {...binding, ...wrong}));
  }
});

test('rejects duplicate keys, noncanonical challenges, oversized and malformed inputs', () => {
  for (const bytes of [Buffer.from('{"id":"' + binding.id + '",' + JSON.stringify(reply).slice(1)),
    encode({...reply, extra: true}), encode({...reply, pairing_challenge: 'A'.repeat(42) + 'B'}),
    Buffer.concat([encode(reply), Buffer.alloc(512, 32)]), Buffer.from([255]), encode(req)])
    assert.throws(() => parseRenewal(bytes, reply.kind, binding), /invalid_browser_renewal/);
});

test('approval digest uses the canonical envelope irrespective of JSON formatting', async () => {
  const input = encodeApprovalInput({runnerPublicKey: Buffer.alloc(32, 1), account: 'account',
    registration: 'reg', runner: 'runner', browserFingerprint: Buffer.alloc(32, 2),
    pairingChallenge: Buffer.alloc(32, 3), issued: 100, expiry: 200});
  const envelope = encodeSignedEnvelope('pairing_approval_v1', input, Buffer.alloc(64, 4));
  const {kind, signature, input: body} = JSON.parse(envelope);
  assert.equal(await approvalDigest(JSON.stringify({signature, input: body, kind}, null, 2)),
    createHash('sha256').update(envelope).digest('base64url'));
  assert.notEqual(await approvalDigest(envelope),
    await approvalDigest(encodeSignedEnvelope('pairing_approval_v1', input, Buffer.alloc(64, 5))));
});
