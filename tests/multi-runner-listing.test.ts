// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcileMultiRunnerListing, runnerRegistrationKey} from '../static/multi-runner-listing.ts';

const a = {source: 'runner-a', name: 'agent', created: 12};
const b = {source: 'runner-b', name: 'agent', created: 12};
const ready = (source: string, sessions: unknown[], options: {scope?: string; revoked?: unknown[]} = {}) =>
  ({expectedSource: source, snapshot: {version: 2, source, availability: 'ready',
    coverage: options.scope ? {kind: 'scoped', scope: options.scope} : {kind: 'complete'},
    sessions, revoked: options.revoked ?? []}});

test('identical session names and creation times keep distinct stable row identities', () => {
  const first = reconcileMultiRunnerListing([], [ready('runner-a', [a]), ready('runner-b', [b])]);
  const reversed = reconcileMultiRunnerListing(first.visible, [ready('runner-b', [b]), ready('runner-a', [a])]);
  assert.notEqual(first.visible[0]?.id, first.visible[1]?.id);
  assert.deepEqual(new Set(first.visible.map(row => row.id)), new Set(reversed.visible.map(row => row.id)));
  assert.deepEqual(reversed.shown, reversed.visible);
  assert.deepEqual(reversed.ended, []);
});

test('one runner with two registrations keeps two exact display identities', () => {
  assert.notEqual(runnerRegistrationKey({registrationId: 'reg-1', runnerId: 'runner-a'}),
    runnerRegistrationKey({registrationId: 'reg-2', runnerId: 'runner-a'}));
});

test('runner filter changes presentation without ending another runner session', () => {
  const listing = reconcileMultiRunnerListing([a, b], [ready('runner-a', [a]), ready('runner-b', [b])], 'runner-b');
  assert.deepEqual(listing.shown.map(row => row.source), ['runner-b']);
  assert.equal(listing.visible.length, 2);
  assert.deepEqual(listing.ended, []);
  assert.deepEqual(reconcileMultiRunnerListing([a, b], [ready('runner-a', [a]), ready('runner-b', [b])], 'unknown').shown, []);
});

test('one runner outage preserves the other runner and classifies old rows as unavailable', () => {
  const listing = reconcileMultiRunnerListing([a, b], [
    {expectedSource: 'runner-a', snapshot: {version: 2, source: 'runner-a', availability: 'unavailable'}},
    ready('runner-b', [b]),
  ], 'runner-b');
  assert.deepEqual(listing.shown.map(row => row.source), ['runner-b']);
  assert.deepEqual(listing.unavailable.map(row => row.source), ['runner-a']);
  assert.deepEqual(listing.ended, []);
  assert.deepEqual(listing.revoked, []);
});

test('scope exit and explicit revocation remain distinct, even with a stale visible row', () => {
  const listing = reconcileMultiRunnerListing([a, b], [
    ready('runner-a', [], {scope: 'project'}),
    ready('runner-b', [b], {revoked: [b]}),
  ]);
  assert.deepEqual(listing.visible, []);
  assert.deepEqual(listing.leftScope.map(row => row.source), ['runner-a']);
  assert.deepEqual(listing.revoked.map(row => row.source), ['runner-b']);
  assert.deepEqual(listing.ended, []);
});

test('a forged source fails before producing a combined listing', () => {
  assert.throws(() => reconcileMultiRunnerListing([], [ready('runner-a', [b])]), /invalid_source_snapshot/);
});
