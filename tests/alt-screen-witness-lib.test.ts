// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {parseWitnessStatusLine} from './alt-screen-witness-lib.ts';

test('the witness status tolerates only terminal focus reports after a complete status', () => {
  const status = {offset: 173, pasted: '-', submitted: 0};
  assert.deepEqual(parseWitnessStatusLine('offset=173 p=[-] s=0'), status);
  assert.deepEqual(parseWitnessStatusLine('offset=173 p=[-] s=0^[[I'), status);
  assert.deepEqual(parseWitnessStatusLine('offset=173 p=[-] s=0\x1b[O'), status);
  assert.equal(parseWitnessStatusLine('offset=173 p=[-] s=0garbage'), null);
  assert.equal(parseWitnessStatusLine('offset=173 p=[-] s='), null);
});
