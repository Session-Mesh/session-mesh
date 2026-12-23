// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {encodeApprovalInput, encodeSignedEnvelope} from '../static/local-pairing-v1.ts';

// Navigation tests stub the already verified transport. The zero signature
// deliberately cannot authorize a connection.
export function navigationApproval(expiry: number) {
  const bytes = new Uint8Array(32);
  return encodeSignedEnvelope('pairing_approval_v1', encodeApprovalInput({
    runnerPublicKey: bytes, browserFingerprint: bytes, pairingChallenge: bytes,
    account: 'fixture', registration: 'reg', runner: 'run', issued: expiry - 86400, expiry,
  }), new Uint8Array(64));
}
