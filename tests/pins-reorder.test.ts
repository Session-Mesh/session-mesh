// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {movedPinOrder, orderPins, pinKey} from '../static/pins-reorder.ts';

const rows = [
  {agent: 'codex', id: 'a', label: 'Same', scope: 'device'},
  {agent: 'claude', id: 'a', label: 'Same', scope: 'shared'},
  {agent: 'codex', id: 'b', label: 'Other', scope: 'device'},
];

test('stable identity distinguishes agents and ignores labels and live sessions', () => {
  assert.equal(pinKey(rows[0]!), 'codex:a');
  assert.notEqual(pinKey(rows[0]!), pinKey(rows[1]!));
  assert.equal(pinKey({...rows[0]!, label: 'Renamed', session: 'new-live-id'}), 'codex:a');
});

test('saved identity preference preserves current object metadata and source arrays', () => {
  const saved = ['codex:b', 'codex:a', 'claude:a'];
  const result = orderPins(rows, saved);
  assert.deepEqual(result.map(pinKey), saved);
  assert.equal(result[0], rows[2]);
  assert.equal(result[2], rows[1]);
  assert.deepEqual(rows.map(pinKey), ['codex:a', 'claude:a', 'codex:b']);
  assert.deepEqual(saved, ['codex:b', 'codex:a', 'claude:a']);
});

test('new identities precede surviving saved identities in their current relative order', () => {
  assert.deepEqual(orderPins(rows, ['removed:x', 'codex:b', 'codex:a']).map(pinKey),
    ['claude:a', 'codex:b', 'codex:a']);
  const newest = {agent: 'codex', id: 'new', scope: 'shared'};
  assert.deepEqual(orderPins([newest, ...rows], ['codex:b', 'claude:a', 'codex:a']).map(pinKey),
    ['codex:new', 'codex:b', 'claude:a', 'codex:a']);
});

test('invalid saved data and duplicate entries cannot lose or duplicate pins', () => {
  for (const saved of [null, undefined, {}, 4, 'codex:b']) {
    assert.deepEqual(orderPins(rows, saved), rows);
  }
  assert.deepEqual(orderPins(rows, [false, 'codex:b', {}, 'codex:b', 'claude:a']).map(pinKey),
    ['codex:a', 'codex:b', 'claude:a']);
  assert.deepEqual(orderPins([], ['codex:a']), []);
});

test('filtered insertion moves the whole list and preserves every other relative position', () => {
  const full = ['a', 'hidden-1', 'b', 'hidden-2', 'c'];
  assert.deepEqual(movedPinOrder(full, 'c', 'a', false), ['c', 'a', 'hidden-1', 'b', 'hidden-2']);
  assert.deepEqual(movedPinOrder(full, 'a', 'b', true), ['hidden-1', 'b', 'a', 'hidden-2', 'c']);
  assert.deepEqual(movedPinOrder(full, 'c', 'b', true), ['a', 'hidden-1', 'b', 'c', 'hidden-2']);
  assert.deepEqual(full, ['a', 'hidden-1', 'b', 'hidden-2', 'c']);
});

test('invalid, self, singleton and unchanged moves preserve order', () => {
  for (const [dragged, target, after] of [['a', 'a', false], ['missing', 'a', true],
    ['a', 'missing', false], ['a', 'b', false], ['b', 'a', true]] as const) {
    assert.deepEqual(movedPinOrder(['a', 'b'], dragged, target, after), ['a', 'b']);
  }
  assert.deepEqual(movedPinOrder([], 'a', 'b', false), []);
  assert.deepEqual(movedPinOrder(['a'], 'a', 'a', true), ['a']);
});

test('all insertion pairs preserve membership and the order of unaffected identities', () => {
  const full = ['a', 'b', 'c', 'd', 'e'];
  for (const dragged of full) for (const target of full) for (const after of [false, true]) {
    const result = movedPinOrder(full, dragged, target, after);
    assert.deepEqual([...result].sort(), full);
    assert.deepEqual(result.filter(key => key !== dragged), full.filter(key => key !== dragged));
    if (dragged !== target) assert.equal(result.indexOf(dragged), result.indexOf(target) + (after ? 1 : -1));
  }
});
