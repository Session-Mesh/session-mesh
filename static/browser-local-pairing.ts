// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {exact, parseJsonStrict} from './demo-view-contract.ts';

/** Values are learned only from a locally scanned or pasted runner record. */
export type LocalRunnerPairing = Readonly<{
  runnerPublicKey: string;
  pairingChallenge: string;
}>;

const invalid = (): never => { throw new TypeError('local_runner_pairing_invalid'); };
// 32 bytes as unpadded base64url. The final character must have zero pad bits.
const canonical32 = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);

/** Validate the invitation independently of discovery, including untrusted form prefill. */
export function parseLocalRunnerPairing(source: string): LocalRunnerPairing {
  if (typeof source !== 'string' || new TextEncoder().encode(source).length > 256) invalid();
  let value: unknown;
  try { value = parseJsonStrict(source); } catch { return invalid(); }
  if (!exact(value, ['version', 'runner_public_key', 'pairing_challenge'])) return invalid();
  if (value.version !== 1 || !canonical32(value.runner_public_key) ||
      !canonical32(value.pairing_challenge)) return invalid();
  return {runnerPublicKey: value.runner_public_key, pairingChallenge: value.pairing_challenge};
}

/** Construct the first answer's control fields; evidence and DTLS must still be verified. */
export function newInitialPairingAnswer(pairing: LocalRunnerPairing):
  Readonly<{attempt_nonce: string; pairing_challenge: string}> {
  const runnerPublicKey = pairing.runnerPublicKey;
  const pairingChallenge = pairing.pairingChallenge;
  if (!canonical32(runnerPublicKey) || !canonical32(pairingChallenge)) invalid();
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const encoded = btoa(String.fromCharCode(...nonce)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {attempt_nonce: encoded, pairing_challenge: pairingChallenge};
}
