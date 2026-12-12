// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {parseSourceSnapshot, reconcileSourceSnapshots} from '../static/source-bound-session.ts';

const a = {source: 'runner-a', name: 'agent', created: 12};
const b = {source: 'runner-b', name: 'agent', created: 12};
const ready = (source: string, sessions: unknown[], revoked: unknown[] = []) =>
  parseSourceSnapshot({version: 2, source, availability: 'ready', coverage: {kind: 'complete'}, sessions, revoked}, source)!;

test('one source cannot claim another source and malformed combined data is refused', () => {
  assert.equal(parseSourceSnapshot({version: 2, source: 'runner-b', availability: 'ready',
    coverage: {kind: 'complete'}, sessions: [a]}, 'runner-a'), null);
  assert.equal(parseSourceSnapshot({version: 2, source: 'runner-a', availability: 'ready',
    coverage: {kind: 'complete'}, sessions: [b]}, 'runner-a'), null);
  assert.equal(parseSourceSnapshot({version: 1, source: 'runner-a', availability: 'ready',
    coverage: {kind: 'complete'}, sessions: [a]}, 'runner-a'), null);
  assert.equal(parseSourceSnapshot({version: 2, source: 'runner-a', availability: 'ready',
    coverage: {kind: 'complete'}, sessions: [a, a]}, 'runner-a'), null);
  assert.equal(parseSourceSnapshot({version: 2, source: 'runner-a', availability: 'unavailable',
    sessions: []}, 'runner-a'), null);
  assert.equal(parseSourceSnapshot({version: 2, source: 'runner-a', availability: 'ready',
    coverage: {kind: 'complete'}, sessions: [], revoked: null}, 'runner-a'), null);
});

test('identical names and creation times remain separate across sources', () => {
  assert.deepEqual(reconcileSourceSnapshots([a, b], [ready('runner-a', [], [a]), ready('runner-b', [b])]), {
    visible: [b], ended: [], leftScope: [], revoked: [a], unavailable: [],
  });
});

test('a missing or unavailable source is not a healthy empty listing', () => {
  const outage = parseSourceSnapshot({version: 2, source: 'runner-a', availability: 'unavailable'}, 'runner-a')!;
  for (const snapshots of [[outage, ready('runner-b', [b])], [ready('runner-b', [b])]]) {
    assert.deepEqual(reconcileSourceSnapshots([a, b], snapshots), {
      visible: [b], ended: [], leftScope: [], revoked: [], unavailable: [a],
    });
  }
});

test('scoped omission is not an end and duplicate source snapshots are refused', () => {
  const scoped = parseSourceSnapshot({version: 2, source: 'runner-a', availability: 'ready',
    coverage: {kind: 'scoped', scope: 'project'}, sessions: []}, 'runner-a')!;
  assert.deepEqual(reconcileSourceSnapshots([a], [scoped]).leftScope, [a]);
  assert.throws(() => reconcileSourceSnapshots([], [scoped, scoped]), /duplicate_source/);
});

test('reconciliation rejects forged runtime rows from another source', () => {
  const forged = {version: 2, source: 'runner-a', availability: 'ready',
    coverage: {kind: 'complete'}, sessions: [b], revoked: [b]};
  assert.throws(() => reconcileSourceSnapshots([b], [forged as never]), /invalid_source_snapshot/);
  assert.throws(() => reconcileSourceSnapshots([{...a, created: NaN}], []), /invalid_previous_session/);
  assert.throws(() => reconcileSourceSnapshots([a, a], [ready('runner-a', [])]), /duplicate_previous_session/);
});

test('a large valid catalogue and revocation list do not hit the argument limit', () => {
  const rows = Array.from({length: 150_000}, (_, created) => ({source: 'runner-a', name: 'agent', created}));
  const snapshot = ready('runner-a', rows, rows);
  const result = reconcileSourceSnapshots([], [snapshot]);
  assert.equal(result.visible.length, 0);
  assert.equal(result.revoked.length, rows.length);
  assert.deepEqual(result.revoked[0], rows[0]);
  assert.deepEqual(result.revoked.at(-1), rows.at(-1));
});
