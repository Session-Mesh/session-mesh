// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The pure part of the page's "Local clients" panel (static/local-clients-panel.ts): the answer of
// GET /api/local-clients is shown only with its exact shape, the indicator counts the readers of
// one incarnation (name and creation time, never the name alone), and the grant boxes keep
// replay => output => list.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {cascadeRights, localReaders, parseLocalClients, rightsOf} from '../static/pane-actions.ts';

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
  test('a malformed answer is never shown', () => {
    for (const bad of [null, [], 'x', {}, {enabled: 'yes'}, {...STATE, observed: undefined},
      {...STATE, pending: [{...STATE.pending[0], code: 7}]},
      {...STATE, pending: [{...STATE.pending[0], session: {name: 'alpha'}}]},
      {...STATE, clients: [{...STATE.clients[0], grants: [{session: ALPHA, rights: ['input']}]}]},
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
  const none = {list: false, output: false, replay: false};
  test('ticking a right ticks what it needs', () => {
    assert.deepEqual(cascadeRights(none, 'replay', true), {list: true, output: true, replay: true});
    assert.deepEqual(cascadeRights(none, 'output', true), {list: true, output: true, replay: false});
    assert.deepEqual(cascadeRights(none, 'list', true), {list: true, output: false, replay: false});
  });
  test('clearing a right clears what needs it', () => {
    const all = {list: true, output: true, replay: true};
    assert.deepEqual(cascadeRights(all, 'list', false), none);
    assert.deepEqual(cascadeRights(all, 'output', false), {list: true, output: false, replay: false});
    assert.deepEqual(cascadeRights(all, 'replay', false), {list: true, output: true, replay: false});
  });
  test('what is sent never breaks replay => output => list', () => {
    assert.deepEqual(rightsOf({list: false, output: false, replay: true}), ['list', 'output', 'replay']);
    assert.deepEqual(rightsOf({list: false, output: true, replay: false}), ['list', 'output']);
    assert.deepEqual(rightsOf(none), []);
  });
});
