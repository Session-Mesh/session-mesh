// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createRunnerAssociationDouble} from './helpers/runner-association-double.ts';

const browser1 = 'browser-session-one';
const browser2 = 'browser-session-two';
const runner1 = 'runner-proof-one';
const runner2 = 'runner-proof-two';

function double(maxPendingPerBrowser = 1, maxAssociationsPerBrowser = 1) {
  return createRunnerAssociationDouble({
    browserSessions: new Map([
      [browser1, {sessionId: 'session-one', accountId: 'same-account'}],
      [browser2, {sessionId: 'session-two', accountId: 'same-account'}],
    ]),
    runners: new Map([[runner1, 'runner-one'], [runner2, 'runner-two']]),
    selectionLifetimeMs: 100,
    maxPendingPerBrowser,
    maxAssociationsPerBrowser,
  });
}

function selected(result: ReturnType<ReturnType<typeof double>['select']>): string {
  if (result.kind !== 'selected') throw new Error('expected a selection');
  return result.id;
}

test('wrong runner sees no invitation and cannot consume the selection', () => {
  const service = double();
  const id = selected(service.select(browser1, 'runner-one'));
  assert.deepEqual(service.invitations(runner2), []);
  assert.deepEqual(service.accept(runner2, id), {kind: 'rejected', testReason: 'wrong-runner'});
  assert.equal(service.invitations(runner1).length, 1);
  assert.equal(service.associationsForTest().length, 0);
});

test('expiration with an injected clock creates no association', () => {
  const service = double();
  const id = selected(service.select(browser1, 'runner-one'));
  service.advanceClock(100);
  assert.deepEqual(service.invitations(runner1), []);
  assert.deepEqual(service.accept(runner1, id), {kind: 'rejected', testReason: 'expired'});
  assert.deepEqual(service.status(browser1, id), {kind: 'not-confirmed'});
  assert.equal(service.associationsForTest().length, 0);
});

test('a selection is consumed once and status is bound to that selection', () => {
  const service = double(2);
  const first = selected(service.select(browser1, 'runner-one'));
  const second = selected(service.select(browser1, 'runner-one'));
  assert.equal(service.accept(runner1, first).kind, 'accepted');
  assert.deepEqual(service.accept(runner1, first), {kind: 'rejected', testReason: 'consumed'});
  assert.equal(service.status(browser1, first).kind, 'accepted');
  assert.deepEqual(service.status(browser1, second), {kind: 'not-confirmed'});
  assert.equal(service.associationsForTest().length, 1);
});

test('selection and association capacities are separate refusals', () => {
  const service = double();
  const first = selected(service.select(browser1, 'runner-one'));
  assert.deepEqual(service.select(browser1, 'runner-two'), {kind: 'capacity'});
  assert.equal(service.accept(runner1, first).kind, 'accepted');
  const second = selected(service.select(browser1, 'runner-two'));
  assert.deepEqual(service.accept(runner2, second), {kind: 'rejected', testReason: 'capacity'});
  assert.equal(service.associationsForTest().length, 1);
});

test('two actor success exposes only an opaque invitation and exact-session status', () => {
  const service = double();
  const selection = service.select(browser1, 'runner-one');
  const id = selected(selection);
  assert.equal(JSON.stringify(selection).includes(runner1), false);
  assert.equal(JSON.stringify(selection).includes(browser1), false);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const invitations = service.invitations(runner1);
  assert.deepEqual(invitations, [{id, expiresAt: 100}]);
  assert.equal(JSON.stringify(invitations).includes(browser1), false);
  assert.equal(JSON.stringify(invitations).includes(runner1), false);
  const accepted = service.accept(runner1, id);
  assert.equal(accepted.kind, 'accepted');
  assert.deepEqual(service.status(browser2, id), {kind: 'not-confirmed'});
  assert.equal(service.status(browser1, id).kind, 'accepted');
  assert.equal(service.associationsForTest().length, 1);
  assert.equal(JSON.stringify(service.associationsForTest()).includes(browser1), false);
  assert.equal(JSON.stringify(service.associationsForTest()).includes(runner1), false);
});

test('two accept attempts yield one association', async () => {
  const service = double();
  const id = selected(service.select(browser1, 'runner-one'));
  const results = await Promise.all([
    Promise.resolve().then(() => service.accept(runner1, id)),
    Promise.resolve().then(() => service.accept(runner1, id)),
  ]);
  assert.deepEqual(results.map(result => result.kind), ['accepted', 'rejected']);
  assert.equal(service.associationsForTest().length, 1);
  assert.deepEqual(service.invitations(runner1), []);
});
