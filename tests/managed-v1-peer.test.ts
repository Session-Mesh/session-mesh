// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createHash, X509Certificate} from 'node:crypto';
import {test} from 'node:test';
import {createSelfSignedCertificate, HashAlgorithm, NamedCurveAlgorithm, SignatureAlgorithm,
  type RTCPeerConnection} from 'werift';
import {observeApprovedBrowserCertificate} from '../backend/readonly-runner/managed-v1-peer.ts';

const generated = await createSelfSignedCertificate({hash: HashAlgorithm.sha256_4,
  signature: SignatureAlgorithm.ecdsa_3}, NamedCurveAlgorithm.secp256r1_23);
const certificate = new X509Certificate(generated.certPem);
const raw = certificate.raw;
const fingerprint = createHash('sha256').update(raw).digest();
const validTime = Math.max(certificate.validFromDate.getTime(), Date.now());

function peer(state: string, remoteCertificate?: Buffer): Pick<RTCPeerConnection, 'sctpTransport'> {
  return {sctpTransport: {dtlsTransport: {state, dtls: {remoteCertificate}}} as
    RTCPeerConnection['sctpTransport']};
}

test('only the connected data-channel DTLS certificate can satisfy local approval', () => {
  const observed = observeApprovedBrowserCertificate(peer('connected', raw), fingerprint, validTime);
  assert.deepEqual(observed.fingerprint, Uint8Array.from(fingerprint));
  assert.equal(observed.expiresAtMs, certificate.validToDate.getTime());
  fingerprint.fill(0);
  assert.notDeepEqual(observed.fingerprint, fingerprint);
});

test('SDP or an unconnected transport cannot stand in for the actual certificate', () => {
  const expected = createHash('sha256').update(raw).digest();
  assert.throws(() => observeApprovedBrowserCertificate(peer('connecting', raw), expected, validTime),
    /pairing_peer_certificate_invalid/);
  assert.throws(() => observeApprovedBrowserCertificate(peer('connected'), expected, validTime),
    /pairing_peer_certificate_invalid/);
  assert.throws(() => observeApprovedBrowserCertificate({sctpTransport: undefined}, expected, validTime),
    /pairing_peer_certificate_invalid/);
});

test('different approval, invalid length or expired certificate fails closed', () => {
  const expected = createHash('sha256').update(raw).digest();
  const different = Buffer.from(expected);
  different[0] ^= 0x80;
  assert.throws(() => observeApprovedBrowserCertificate(peer('connected', raw), different, validTime),
    /pairing_peer_certificate_invalid/);
  assert.throws(() => observeApprovedBrowserCertificate(peer('connected', raw), expected.subarray(1), validTime),
    /pairing_peer_certificate_invalid/);
  assert.throws(() => observeApprovedBrowserCertificate(peer('connected', raw), expected,
    certificate.validToDate.getTime()), /pairing_peer_certificate_invalid/);
  assert.throws(() => observeApprovedBrowserCertificate(peer('connected', raw), expected,
    certificate.validFromDate.getTime() - 1), /pairing_peer_certificate_invalid/);
});
