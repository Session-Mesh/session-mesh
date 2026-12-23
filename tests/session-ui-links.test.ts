// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionReferences, resolveSessionReference, sessionName } from '../static/session-reference.ts';

test('prose and terminal reference detection share exact tokens and offsets', () => {
  const text = 'Open (mesh://qa-test), qa-test. Not /qa-test https://example.test/qa-test mesh://qa-test/path qa-test.bak QA-test.';
  const all = [...sessionReferences(text)];
  assert.deepEqual(all.map(ref => [ref.text, text.slice(ref.index, ref.index + ref.text.length)]),
    [['Open', 'Open'], ['mesh://qa-test', 'mesh://qa-test'], ['qa-test', 'qa-test'], ['Not', 'Not'], ['QA-test', 'QA-test']]);
  const current = [{ name: 'qa-test', created: 12 }];
  assert.deepEqual(all.filter(ref => ref.explicit || resolveSessionReference(ref.name, current)).map(ref => ref.text),
    ['mesh://qa-test', 'qa-test']);
  assert.equal(sessionName('mesh://qa-test/path'), null);
  assert.equal(sessionName('mesh://qa-test?query'), null);
  assert.equal(sessionName('mesh://'), null);
  assert.equal(sessionName('mesh://' + 'x'.repeat(49)), null);
});

test('a session reference requires a unique name and a valid creation timestamp', () => {
  const first = { name: 'qa-test', created: 123 };
  assert.deepEqual(resolveSessionReference('qa-test', [first]), first);
  assert.equal(resolveSessionReference('QA-test', [first]), null);
  assert.equal(resolveSessionReference('qa-test', [first, { name: 'qa-test', created: 124 }]), null);
  assert.equal(resolveSessionReference('qa-test', [first, { name: 'qa-test', created: null }]), null);
  for (const created of [0, -1, NaN, Infinity, null]) assert.equal(resolveSessionReference('qa-test', [{name:'qa-test', created}]), null);
});

test('tracker-shaped bare identifiers are reserved, including when a session has that name', () => {
  for (const name of ['T-8e8e', 'P-7A7A', 'N-0000d001', 'T-ab']) {
    const target = { name, created: 123 };
    assert.equal(sessionName(name), null);
    assert.deepEqual(sessionName(`mesh://${name}`), { name, explicit: true });
    assert.deepEqual([...sessionReferences(`(${name}), mesh://${name}.`)].map(ref => ref.text), [`mesh://${name}`]);
    assert.deepEqual(resolveSessionReference(name, [target]), target);
  }
  for (const name of ['t-8e8e', 'T-a', 'T-xyz', 'other']) {
    assert.deepEqual(sessionName(name), { name, explicit: false });
  }
});
