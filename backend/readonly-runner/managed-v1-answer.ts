// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {timingSafeEqual} from 'node:crypto';
import type {RTCPeerConnection, RTCDataChannel} from 'werift';
import {parseSignedEnvelope} from '../../static/local-pairing-v1.ts';
import {sdpToDescription} from '../../static/runner-signaling-v1.ts';
import type {LocalPairingDecision} from './local-pairing-provider.ts';

/** The answer, current peer, selected data channel and approval must refer to one browser. */
export function verifyManagedV1Answer(peer: Pick<RTCPeerConnection, 'sctpTransport' | 'currentRemoteDescription'>,
  channel: Pick<RTCDataChannel, 'sctp'>, answerSdp: string, decision: LocalPairingDecision,
  observedFingerprint: Uint8Array, certificateExpiryMs: number): void {
  try {
    const installed = peer.currentRemoteDescription;
    if (!peer.sctpTransport || channel.sctp !== peer.sctpTransport ||
        installed?.type !== 'answer' || Buffer.byteLength(installed.sdp, 'utf8') > 256 * 1024)
      throw new Error('answer_peer_mismatch');
    const answer = sdpToDescription('answer', answerSdp);
    // Werift appends trickled ICE candidates to currentRemoteDescription. Compare
    // the closed signaling profile after removing only those mutable ICE lines.
    const stableSdp = installed.sdp.split(/\r\n|\n|\r/).filter(line =>
      !line.startsWith('a=candidate:') && line !== 'a=end-of-candidates').join('\r\n');
    const current = sdpToDescription('answer', stableSdp);
    if (answer.kind !== 'description' || current.kind !== 'description')
      throw new Error('answer_peer_mismatch');
    // The closed profile has one media section and unique attributes. Werift may
    // reorder those attributes or add extmap-allow-mixed while serializing. All
    // identity-bearing fields still have to match the approved answer exactly.
    const stableElements = (rows: typeof answer.elements) => rows.filter(row =>
      row.type !== 'fixed' || (row.name !== 'end_candidates' && row.name !== 'extmap_mixed'))
      .map(row => JSON.stringify(row)).sort();
    if (JSON.stringify(stableElements(current.elements)) !== JSON.stringify(stableElements(answer.elements)))
      throw new Error('answer_peer_mismatch');
    const fingerprints = answer.elements.filter(row => row.type === 'fingerprint');
    const fingerprint = Buffer.from(fingerprints[0]!.sha256.replaceAll(':', ''), 'hex');
    const approval = parseSignedEnvelope(decision.approvalEnvelope);
    if (approval.kind !== 'pairing_approval_v1' ||
        approval.approval.account !== decision.account ||
        approval.approval.registration !== decision.registration ||
        approval.approval.runner !== decision.runner ||
        approval.approval.expiry > Math.floor(certificateExpiryMs / 1000) ||
        !timingSafeEqual(fingerprint, observedFingerprint) ||
        !timingSafeEqual(fingerprint, decision.browserFingerprint) ||
        !timingSafeEqual(fingerprint, approval.approval.browserFingerprint))
      throw new Error('answer_approval_mismatch');
  } catch { throw new Error('pairing_answer_invalid'); }
}
