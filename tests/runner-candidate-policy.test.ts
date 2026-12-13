// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  candidateAddressAllowed, createRemoteCandidateGuard, MAX_REMOTE_CANDIDATES,
  validatePrivateCandidateCidrs,
} from '../static/runner-candidate-policy.ts';

test('public unicast candidates pass while special and private ranges fail closed', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888'])
    assert.equal(candidateAddressAllowed(address), true, address);
  for (const address of ['0.0.0.0', '10.0.0.1', '127.0.0.1', '169.254.1.1', '224.0.0.1',
    '255.255.255.255', '::', '::1', 'fc00::1', 'fe80::1', 'ff02::1'])
    assert.equal(candidateAddressAllowed(address), false, address);
});

test('only explicit aligned RFC 1918 or ULA CIDRs enable private candidate destinations', () => {
  const allowed = validatePrivateCandidateCidrs(['10.0.0.0/8', '172.16.0.0/12', 'fd12:3456::/32']);
  assert.equal(candidateAddressAllowed('10.4.3.2', allowed), true);
  assert.equal(candidateAddressAllowed('172.31.0.8', allowed), true);
  assert.equal(candidateAddressAllowed('fd12:3456::7', allowed), true);
  assert.equal(candidateAddressAllowed('192.168.1.2', allowed), false);
  assert.equal(candidateAddressAllowed('127.0.0.1', allowed), false);
  assert.equal(candidateAddressAllowed('169.254.1.2', allowed), false);
  for (const invalid of [
    ['0.0.0.0/0'], ['192.168.1.1/24'], ['169.254.0.0/16'], ['127.0.0.0/8'],
    ['10.0.0.0/8', '10.0.0.0/8'], Array(17).fill('10.0.0.0/8'), '10.0.0.0/8',
  ]) assert.throws(() => validatePrivateCandidateCidrs(invalid));
});

test('remote candidate guard stops after the aggregate cap', () => {
  const allow = createRemoteCandidateGuard([]);
  for (let i = 0; i < MAX_REMOTE_CANDIDATES; i++) assert.equal(allow('8.8.8.8'), 'accepted');
  assert.equal(allow('8.8.8.8'), 'too_many');
  assert.equal(allow('8.8.8.8'), 'too_many');
});

test('remote candidate guard counts refused addresses toward the cap', () => {
  const allow = createRemoteCandidateGuard([]);
  assert.equal(allow('10.0.0.1'), 'address_refused');
  assert.equal(allow('8.8.8.8'), 'accepted');
});
