// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {RTCPeerConnection, RTCDataChannel} from 'werift';
import {verifyManagedV1Answer} from './managed-v1-answer.ts';
import {observeApprovedBrowserCertificate} from './managed-v1-peer.ts';
import {sendProofAndAwaitReady, type PairingProofInput, type PairingReadyHandoff} from './managed-v1-proof.ts';

export type ManagedV1PairingInput = Omit<PairingProofInput, 'channel'> & Readonly<{
  channel: PairingProofInput['channel'] & Pick<RTCDataChannel, 'sctp'>;
  peer: Pick<RTCPeerConnection, 'sctpTransport' | 'currentRemoteDescription' | 'close'>;
  scope: Readonly<{account: string; registration: string; runner: string}>;
}>;

/** Bind the selected local approval to the connected peer before any proof or inventory. */
export async function completeManagedV1Pairing(input: ManagedV1PairingInput): Promise<PairingReadyHandoff> {
  try {
    const {decision, scope} = input;
    if (!scope || scope.account !== decision.account || scope.registration !== decision.registration ||
        scope.runner !== decision.runner ||
        (decision.mode === 'new' && decision.operatorConfirmed !== true))
      throw new Error('pairing_scope_invalid');
    const observed = observeApprovedBrowserCertificate(input.peer, decision.browserFingerprint);
    if (observed.expiresAtMs !== decision.browserCertificateExpiresMs)
      throw new Error('pairing_peer_certificate_invalid');
    verifyManagedV1Answer(input.peer, input.channel, input.answerSdp, decision,
      observed.fingerprint, observed.expiresAtMs);
    return await sendProofAndAwaitReady(input);
  } catch (error) {
    try { input.channel.close(); } catch { /* Preserve the pairing failure. */ }
    try { await input.peer.close(); } catch { /* Preserve the pairing failure. */ }
    throw error;
  }
}
