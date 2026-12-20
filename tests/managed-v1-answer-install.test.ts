// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {installManagedV1Answer} from '../backend/readonly-runner/managed-v1-answer-install.ts';

const bytes = (value: number) => new Uint8Array(32).fill(value);
const attempt = {account: 'account', registration: 'registration', runner: 'runner',
  selection: 'selection', answerSdp: 'answer A', attemptNonce: bytes(1),
  pairingChallenge: bytes(2), browserFingerprint: bytes(3)};

test('new pairing approves the exact answer before installing any remote SDP', async () => {
  const order: string[] = [];
  await installManagedV1Answer({attempt, signal: new AbortController().signal,
    preConsent: async approved => {
      assert.equal(approved.answerSdp, 'answer A');
      assert.equal(approved.selection, 'selection');
      order.push('approved');
    }, hasActiveApproval: async () => { throw new Error('unexpected'); },
    publishCandidates: async () => { order.push('published'); },
    install: async sdp => { assert.equal(sdp, 'answer A'); order.push('installed'); }});
  assert.deepEqual(order, ['approved', 'installed', 'published']);
});

test('a mutable callback cannot replace the answer installed after approval', async () => {
  const mutable = {...attempt, browserFingerprint: bytes(3), attemptNonce: bytes(1),
    pairingChallenge: bytes(2)};
  let installed = '';
  await installManagedV1Answer({attempt: mutable, signal: new AbortController().signal,
    preConsent: async approved => {
      assert.equal(approved.answerSdp, 'answer A');
      Object.assign(approved, {answerSdp: 'substituted answer'});
      approved.browserFingerprint.fill(9);
      mutable.answerSdp = 'substituted answer';
      mutable.browserFingerprint.fill(9);
    }, hasActiveApproval: async () => false,
    publishCandidates: async () => {},
    install: async sdp => { installed = sdp; }});
  assert.equal(installed, 'answer A');
});

test('denial or console closure before installation leaves remote SDP untouched', async () => {
  for (const reason of ['deny', 'close'] as const) {
    const controller = new AbortController(); let installed = false;
    const result = installManagedV1Answer({attempt, signal: controller.signal,
      preConsent: async () => {
        if (reason === 'deny') throw new Error('pairing_denied');
        controller.abort();
      }, hasActiveApproval: async () => false,
      publishCandidates: async () => assert.fail(),
      install: async () => { installed = true; }});
    await assert.rejects(result, /pairing_denied/);
    assert.equal(installed, false, reason);
  }
});

test('existing pairing needs an active exact stored approval before remote SDP', async () => {
  let installed = false;
  const {pairingChallenge: _unused, ...existing} = attempt;
  await assert.rejects(installManagedV1Answer({attempt: existing, signal: new AbortController().signal,
    preConsent: async () => { throw new Error('unexpected'); },
    hasActiveApproval: async scope => {
      assert.equal(scope.registration, 'registration');
      assert.deepEqual(scope.browserFingerprint, bytes(3));
      return false;
    }, publishCandidates: async () => assert.fail(), install: async () => { installed = true; }}), /pairing_denied/);
  assert.equal(installed, false);
  await installManagedV1Answer({attempt: existing, signal: new AbortController().signal,
    preConsent: async () => { throw new Error('unexpected'); },
    hasActiveApproval: async () => true,
    publishCandidates: async () => {},
    install: async sdp => { assert.equal(sdp, 'answer A'); installed = true; }});
  assert.equal(installed, true);
});

test('failed or cancelled installation never publishes ICE candidates', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController();
    await assert.rejects(installManagedV1Answer({attempt, signal: controller.signal,
      preConsent: async () => {}, hasActiveApproval: async () => false,
      install: async () => {
        if (abort) controller.abort();
        else throw new Error('install_failed');
      },
      publishCandidates: async () => assert.fail('unexpected publication'),
    }), abort ? /pairing_denied/ : /install_failed/);
  }
});
