// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {PreConsentAttempt} from './managed-v1-consent.ts';

/** Install only the exact answer whose pin and attempt were approved locally. */
export async function installManagedV1Answer(input: Readonly<{
  attempt: Omit<PreConsentAttempt, 'pairingChallenge'> & {pairingChallenge?: Uint8Array};
  signal: AbortSignal;
  preConsent: (attempt: PreConsentAttempt) => Promise<void>;
  hasActiveApproval: (scope: Readonly<{registration: string; runner: string;
    browserFingerprint: Uint8Array}>) => Promise<boolean>;
  publishCandidates: () => Promise<void>;
  install: (answerSdp: string) => Promise<void>;
}>): Promise<void> {
  const attempt = {...input.attempt,
    attemptNonce: Uint8Array.from(input.attempt.attemptNonce),
    browserFingerprint: Uint8Array.from(input.attempt.browserFingerprint),
    ...(input.attempt.pairingChallenge ?
      {pairingChallenge: Uint8Array.from(input.attempt.pairingChallenge)} : {})};
  if (input.signal.aborted) throw new Error('pairing_denied');
  if (attempt.pairingChallenge) await input.preConsent({...attempt,
    attemptNonce: Uint8Array.from(attempt.attemptNonce),
    browserFingerprint: Uint8Array.from(attempt.browserFingerprint),
    pairingChallenge: Uint8Array.from(attempt.pairingChallenge)});
  else if (!await input.hasActiveApproval({registration: attempt.registration,
    runner: attempt.runner, browserFingerprint: Uint8Array.from(attempt.browserFingerprint)}))
    throw new Error('pairing_denied');
  if (input.signal.aborted) throw new Error('pairing_denied');
  await input.install(attempt.answerSdp);
  if (input.signal.aborted) throw new Error('pairing_denied');
  await input.publishCandidates();
}
