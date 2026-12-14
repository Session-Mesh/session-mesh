// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {newInitialPairingAnswer, parseLocalRunnerPairing} from '../static/browser-local-pairing.ts';

const encode = (value: Uint8Array): string => Buffer.from(value).toString('base64url');
const key = encode(Uint8Array.from({length: 32}, (_, i) => i));
const challenge = encode(Uint8Array.from({length: 32}, (_, i) => i + 32));
const local = JSON.stringify({version: 1, runner_public_key: key, pairing_challenge: challenge});

test('reads exact local runner record and creates fresh answer control', () => {
  const parsed = parseLocalRunnerPairing(local);
  assert.deepEqual(parsed, {runnerPublicKey: key, pairingChallenge: challenge});
  const first = newInitialPairingAnswer(parsed);
  const second = newInitialPairingAnswer(parsed);
  assert.deepEqual(Object.keys(first).sort(), ['attempt_nonce', 'pairing_challenge']);
  assert.equal(first.pairing_challenge, challenge);
  assert.equal(Buffer.from(first.attempt_nonce, 'base64url').length, 32);
  assert.notEqual(first.attempt_nonce, second.attempt_nonce);
});

test('rejects URLs, discovery decoration, duplicate keys, and noncanonical bytes', () => {
  const invalid = [
    `https://example.test/pair?data=${encodeURIComponent(local)}`,
    JSON.stringify({version: 1, runner_public_key: key, pairing_challenge: challenge, registration_id: 'r'}),
    `{"version":1,"version":1,"runner_public_key":"${key}","pairing_challenge":"${challenge}"}`,
    JSON.stringify({version: 2, runner_public_key: key, pairing_challenge: challenge}),
    JSON.stringify({version: 1, runner_public_key: `${key.slice(0, -1)}B`, pairing_challenge: challenge}),
    JSON.stringify({version: 1, runner_public_key: key, pairing_challenge: `${challenge}=`}),
    ' '.repeat(257),
  ];
  for (const value of invalid) assert.throws(() => parseLocalRunnerPairing(value), /local_runner_pairing_invalid/);
});

test('answer control rejects malformed local bytes', () => {
  assert.throws(() => newInitialPairingAnswer({runnerPublicKey: 'short', pairingChallenge: challenge}),
    /local_runner_pairing_invalid/);
  assert.throws(() => newInitialPairingAnswer({runnerPublicKey: key, pairingChallenge: 'short'}),
    /local_runner_pairing_invalid/);
});

test('answer control uses one snapshot of caller-owned pairing fields', () => {
  let keyReads = 0, challengeReads = 0;
  const mutable = {
    get runnerPublicKey() { keyReads++; return keyReads === 1 ? key : 'short'; },
    get pairingChallenge() { challengeReads++; return challengeReads === 1 ? challenge : 'short'; },
  };
  assert.equal(newInitialPairingAnswer(mutable).pairing_challenge, challenge);
  assert.equal(keyReads, 1);
  assert.equal(challengeReads, 1);
});
