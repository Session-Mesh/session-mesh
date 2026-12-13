// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {createInventoryEnvelope, parseAllowedSessions, parseLocalInventory, parseSelection} from
  '../backend/readonly-runner/managed-inventory.ts';

const one = {name: 'codex-session', created: 1_800_000_000.125};
const two = {name: 'claude-session', created: 1_800_000_000.875};

test('managed inventory exposes only bounded exact identities', () => {
  assert.deepEqual(parseAllowedSessions([one, two]), [one, two]);
  assert.deepEqual(parseAllowedSessions(undefined), []);
  assert.deepEqual(parseLocalInventory([{...one, pid: 12, cwd: '/private', activity: 1, attached: 0, meta: {}}]), [one]);
  assert.equal(createInventoryEnvelope([one, two]), JSON.stringify({v: 2, t: 'inventory', sessions: [one, two]}));
});

test('managed inventory rejects malformed, duplicate, or overlarge identities', () => {
  assert.throws(() => parseAllowedSessions([{...one, created: 0}]), /managed_config_invalid/);
  assert.throws(() => parseAllowedSessions([{...one, created: Number.NaN}]), /managed_config_invalid/);
  assert.throws(() => parseAllowedSessions([one, one]), /managed_config_invalid/);
  assert.throws(() => parseLocalInventory([two, null]), /pty_inventory_reply_invalid/);
  assert.throws(() => parseAllowedSessions(Array.from({length: 257}, (_, i) => ({name: `s${i}`, created: i + 1}))),
    /managed_config_invalid/);
});

test('selection must match an exact identity in the scoped inventory', () => {
  assert.deepEqual(parseSelection({v: 2, t: 'select', ...one}, [one, two]), one);
  assert.equal(parseSelection({v: 2, t: 'select', name: one.name, created: one.created + 1}, [one, two]), null);
  assert.equal(parseSelection({v: 2, t: 'select', ...one, input: 'forbidden'}, [one]), null);
  assert.equal(parseSelection({v: 1, t: 'select', ...one}, [one]), null);
});
