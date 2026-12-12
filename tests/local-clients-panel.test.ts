// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The pure part of the page's "Local clients" panel (static/local-clients-panel.ts): the answer of
// GET /api/local-clients is shown only with its exact shape, the indicator counts the readers of
// one incarnation (name and creation time, never the name alone), and the grant boxes keep
// replay => output => list, with input => list and resize => list apart from them; a write right is sent
// only when the owner confirmed it, and removing one keeps the rest of the grant.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {addedWriteRights, cascadeRights, choiceOf, isWriteRight, localReaders, parseLocalClients, rightsOf,
  withoutRight} from '../static/pane-actions.ts';

const ALPHA = {name: 'alpha', created: 1764950400.25};
const ALPHA_AGAIN = {name: 'alpha', created: 1764954000.75};
const STATE = {
  enabled: true,
  pending: [{code: 'ABCD2345', label: 'viewer', process: 'process 42 (node)', session: ALPHA, expires_in: 97}],
  observed: [{session: ALPHA, clients: 2}],
  clients: [{client_id: 'lx-1', label: 'viewer', paired_at: 1764950000, grants: [{session: ALPHA, rights: ['list', 'output']}]}],
};

describe('parseLocalClients', () => {
  test('an off extension, and the full shape', () => {
    assert.deepEqual(parseLocalClients({enabled: false}), {enabled: false});
    assert.deepEqual(parseLocalClients(STATE), STATE);
    assert.deepEqual(parseLocalClients({...STATE, pending: [{...STATE.pending[0], session: null, process: null}]})?.enabled, true);
  });
  test('grants that may type into or resize a session', () => {
    const writing = {...STATE, clients: [{...STATE.clients[0], grants: [
      {session: ALPHA, rights: ['list', 'input']},
      {session: ALPHA_AGAIN, rights: ['list', 'output', 'replay', 'input', 'resize']}]}]};
    assert.deepEqual(parseLocalClients(writing), writing);
    const grants = (parseLocalClients(writing) as any).clients[0].grants;
    assert.deepEqual(grants[1].rights.filter(isWriteRight), ['input', 'resize']);
    assert.deepEqual(grants[0].rights.filter((r: any) => !isWriteRight(r)), ['list']);
  });
  test('a malformed answer is never shown', () => {
    for (const bad of [null, [], 'x', {}, {enabled: 'yes'}, {...STATE, observed: undefined},
      {...STATE, pending: [{...STATE.pending[0], code: 7}]},
      {...STATE, pending: [{...STATE.pending[0], session: {name: 'alpha'}}]},
      {...STATE, clients: [{...STATE.clients[0], grants: [{session: ALPHA, rights: ['write']}]}]},
      {...STATE, clients: [{...STATE.clients[0], grants: [{session: ALPHA, rights: ['list', 'Input']}]}]},
      {...STATE, observed: [{session: ALPHA, clients: 0}]},
      {...STATE, observed: [{session: ALPHA, clients: Number.NaN}]}]) {
      assert.equal(parseLocalClients(bad), null, JSON.stringify(bad));
    }
  });
});

describe('localReaders', () => {
  const state = parseLocalClients(STATE);
  test('the readers of this incarnation only', () => {
    assert.equal(localReaders(state, 'alpha', ALPHA.created), 2);
    assert.equal(localReaders(state, 'alpha', ALPHA_AGAIN.created), 0, 'a later incarnation of the same name');
    assert.equal(localReaders(state, 'beta', ALPHA.created), 0);
  });
  test('none while off or unknown', () => {
    assert.equal(localReaders(null, 'alpha', ALPHA.created), 0);
    assert.equal(localReaders({enabled: false}, 'alpha', ALPHA.created), 0);
  });
});

describe('the grant boxes', () => {
  const none = choiceOf([]);
  const of = (...rights: any[]) => choiceOf(rights);
  test('ticking a right ticks what it needs', () => {
    assert.deepEqual(cascadeRights(none, 'replay', true), of('list', 'output', 'replay'));
    assert.deepEqual(cascadeRights(none, 'output', true), of('list', 'output'));
    assert.deepEqual(cascadeRights(none, 'list', true), of('list'));
    assert.deepEqual(cascadeRights(none, 'input', true), of('list', 'input'), 'typing needs the listing only');
    assert.deepEqual(cascadeRights(none, 'resize', true), of('list', 'resize'), 'resizing needs the listing only');
    assert.deepEqual(cascadeRights(of('list', 'output'), 'input', true), of('list', 'output', 'input'));
  });
  test('clearing a right clears what needs it', () => {
    const all = of('list', 'output', 'replay', 'input', 'resize');
    assert.deepEqual(cascadeRights(all, 'list', false), none);
    assert.deepEqual(cascadeRights(all, 'output', false), of('list', 'input', 'resize'), 'output never implies a write right');
    assert.deepEqual(cascadeRights(all, 'replay', false), of('list', 'output', 'input', 'resize'));
    assert.deepEqual(cascadeRights(all, 'input', false), of('list', 'output', 'replay', 'resize'));
    assert.deepEqual(cascadeRights(of('list', 'input'), 'input', false), of('list'), 'the listing stays');
  });
  test('what is sent never breaks replay => output => list, input => list, resize => list', () => {
    assert.deepEqual(rightsOf(of('replay')), ['list', 'output', 'replay']);
    assert.deepEqual(rightsOf(of('output')), ['list', 'output']);
    assert.deepEqual(rightsOf(of('input')), ['list', 'input']);
    assert.deepEqual(rightsOf(of('resize', 'output')), ['list', 'output', 'resize']);
    assert.deepEqual(rightsOf(of('resize', 'input', 'replay', 'list', 'output')), ['list', 'output', 'replay', 'input', 'resize']);
    assert.deepEqual(rightsOf(none), []);
  });
  test('removing one write right keeps the rest of the grant', () => {
    assert.deepEqual(withoutRight(['list', 'output', 'input', 'resize'], 'input'), ['list', 'output', 'resize']);
    assert.deepEqual(withoutRight(['list', 'input'], 'input'), ['list']);
    assert.deepEqual(withoutRight(['list', 'resize'], 'resize'), ['list']);
  });
  test('the write rights a save would add, each needing its confirmation', () => {
    assert.deepEqual(addedWriteRights([], ['list', 'input', 'resize']), ['input', 'resize']);
    assert.deepEqual(addedWriteRights(['list', 'input'], ['list', 'output', 'input']), [], 'a right already held is no addition');
    assert.deepEqual(addedWriteRights(['list', 'input', 'resize'], ['list']), [], 'a reduction asks nothing');
  });
});
