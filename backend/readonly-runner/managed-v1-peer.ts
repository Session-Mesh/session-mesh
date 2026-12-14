// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {createHash, timingSafeEqual, X509Certificate} from 'node:crypto';
import type {RTCPeerConnection} from 'werift';

export type ObservedBrowserCertificate = Readonly<{
  fingerprint: Uint8Array;
  expiresAtMs: number;
}>;

/**
 * Read the certificate from the DTLS transport that carries the data channel.
 * An SDP fingerprint alone is an untrusted signaling claim. Werift also checks
 * its DTLS certificate against that SDP before reporting the transport connected.
 * The caller must close the peer on failure and must not open inventory before
 * this check and the signed pairing_ready exchange both succeed.
 */
export function observeApprovedBrowserCertificate(peer: Pick<RTCPeerConnection, 'sctpTransport'>,
  approvedFingerprint: Uint8Array, nowMs = Date.now()): ObservedBrowserCertificate {
  const transport = peer.sctpTransport?.dtlsTransport;
  const raw = transport?.dtls?.remoteCertificate;
  if (transport?.state !== 'connected' || !Buffer.isBuffer(raw) || raw.length === 0 ||
      !(approvedFingerprint instanceof Uint8Array) || approvedFingerprint.length !== 32 ||
      !Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('pairing_peer_certificate_invalid');
  try {
    const certificate = new X509Certificate(raw);
    const issued = certificate.validFromDate.getTime();
    const expiry = certificate.validToDate.getTime();
    if (!Number.isSafeInteger(issued) || !Number.isSafeInteger(expiry) ||
        issued > nowMs || expiry <= nowMs) throw new Error('pairing_peer_certificate_invalid');
    const observed = createHash('sha256').update(raw).digest();
    if (!timingSafeEqual(observed, approvedFingerprint)) throw new Error('pairing_peer_certificate_invalid');
    return Object.freeze({fingerprint: Uint8Array.from(observed), expiresAtMs: expiry});
  } catch { throw new Error('pairing_peer_certificate_invalid'); }
}
