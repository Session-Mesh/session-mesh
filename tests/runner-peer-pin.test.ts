// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveManagedRemoteFingerprint} from '../static/runner-peer-pin.ts';

const pairedPin = Array(32).fill('ab').join(':');
const staticPin = Array(32).fill('CD').join(':');

test('paired browser pin is selected when it matches the optional static pin', () => {
  assert.equal(resolveManagedRemoteFingerprint(pairedPin.toLowerCase(), pairedPin.toUpperCase()),
    pairedPin.replaceAll(':', '').toUpperCase());
});

test('static lab pin remains the fallback for the legacy accepted response', () => {
  assert.equal(resolveManagedRemoteFingerprint(staticPin, null), staticPin.replaceAll(':', ''));
  assert.equal(resolveManagedRemoteFingerprint(staticPin.replaceAll(':', ''), null), staticPin.replaceAll(':', ''));
});

test('a mismatched paired pin refuses the connection', () => {
  assert.throws(() => resolveManagedRemoteFingerprint(staticPin, pairedPin), /runner_pin_mismatch/);
});

test('missing paired and static pins fail closed', () => {
  assert.throws(() => resolveManagedRemoteFingerprint(undefined, null), /runner_pin_missing/);
});
