// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {switchSource, switchBlocker, switchTargets, sameSwitchSource} from '../static/account-switch-picker.ts';

const revision = 'a'.repeat(64);
const source = {kind: 'mesh', id: 'one', created: 123, account: 'work', account_context_revision: revision,
  switch_qualified: true,
  agent: {type: 'codex', status: 'idle', foreground: true, pid: 77, started: 100,
    session_id: '11111111-1111-1111-1111-111111111111'}};
const profiles = [
  {backend: 'codex', id: 'work', label: 'Work', context_revision: revision, enabled: true, switch_qualified: true},
  {backend: 'codex', id: 'other', label: 'Other', context_revision: 'b'.repeat(64), enabled: true, switch_qualified: true},
  {backend: 'claude', id: 'other', label: 'Claude', context_revision: 'c'.repeat(64), enabled: true, switch_qualified: true},
  {backend: 'codex', id: 'disabled', label: 'Disabled', context_revision: revision, enabled: false, switch_qualified: true},
  {backend: 'codex', id: 'managed', label: 'Managed', context_revision: revision, enabled: true, switch_qualified: true, managed: true},
];

test('only exact, revision-bound live Claude/Codex sessions expose a switch', () => {
  assert.ok(switchSource(source, true));
  for (const changed of [{kind: 'history'}, {created: null}, {switch_qualified: false},
    {agent: {...source.agent, status: undefined}},
    {agent: {...source.agent, foreground: false}},
    {agent: {...source.agent, pid: null}},
    {agent: {...source.agent, type: 'opencode'}}, {agent: {...source.agent, session_id: null}},
    {account_context_revision: null}]) {
    assert.equal(switchSource({...source, ...changed}, true), null);
  }
  assert.equal(switchSource(source, false), null);
  assert.deepEqual(switchTargets(switchSource(source, true)!, profiles).map(p => p.id), ['other']);
  assert.deepEqual(switchTargets(switchSource(source, true)!, [
    ...profiles, {backend: 'codex', id: 'collision', label: 'other',
      context_revision: revision, enabled: false, switch_qualified: false}]).map(p => p.id), [],
    'an id that also names another profile label is ambiguous in the native resolver');
  assert.equal(sameSwitchSource(switchSource(source, true)!, {...source, account: 'other'}), false);
  assert.equal(sameSwitchSource(switchSource(source, true)!, {...source, agent: {...source.agent, status: 'busy'}}), false);
});

test('Pi switches only between qualified named Pi profiles', () => {
  const pi = {...source, agent: {...source.agent, type: 'pi'}};
  const current = switchSource(pi, true);
  assert.ok(current);
  assert.equal(current.agent, 'pi');
  assert.equal(switchSource({...pi, account: null, default_context_revision: revision}, true), null);
  assert.equal(switchSource({...pi, agent: {...pi.agent, status: undefined}}, true), null);
  assert.deepEqual(switchTargets(current, [
    ...profiles, {...profiles[0]!, backend: 'pi'}, {...profiles[1]!, backend: 'pi'},
    {...profiles[1]!, backend: 'pi', id: 'default', label: 'Default'},
    {...profiles[1]!, backend: 'pi', id: 'legacy', label: 'Legacy', switch_qualified: false},
  ]).map(p => p.id), ['other']);
});

test('a bound default session can offer only qualified named profiles', () => {
  assert.equal(switchSource({...source, account: null, account_context_revision: undefined,
    default_context_revision: undefined}, true), null);
  const current = switchSource({...source, account: null, account_context_revision: undefined,
    default_context_revision: revision}, true);
  assert.ok(current);
  assert.deepEqual(switchTargets(current!, profiles).map(p => p.id), ['work', 'other']);
});

test("OpenCode switches only between qualified named OpenCode V2 profiles", () => {
  const opencode = {...source, agent: {...source.agent, type: "opencode", session_id: "ses_exact"}};
  const current = switchSource(opencode, true);
  assert.ok(current);
  assert.equal(switchSource({...opencode, account: "default", default_context_revision: revision}, true), null);
  assert.equal(switchSource({...opencode, switch_qualified: false}, true), null);
  assert.deepEqual(switchTargets(current, [...profiles,
    {...profiles[1]!, backend: "opencode-v2"},
    {...profiles[1]!, backend: "opencode-v2", id: "unqualified", label: "Unqualified", switch_qualified: false},
  ]).map(profile => profile.id), ["other"]);
});

test('an ineligible session names one reason, and none exactly when a switch is offered', () => {
  assert.equal(switchBlocker(source, true), null);
  const unbound = {...source, account_context_revision: undefined};
  assert.equal(switchBlocker(unbound, true), 'noRevision', 'a session launched before the profile migration');
  assert.equal(switchBlocker({...unbound, switch_qualified: false}, true), 'noRevision');
  assert.equal(switchBlocker({...source, account: null, default_context_revision: undefined}, true), 'noRevision');
  assert.equal(switchBlocker({...source, agent: {...source.agent, status: 'busy'}}, true), null);
  assert.equal(switchBlocker({...source, agent: {...source.agent, foreground: false}}, true), 'busy');
  assert.equal(switchBlocker({...source, agent: {...source.agent, session_id: null}}, true), 'noConversation');
  assert.equal(switchBlocker({...source, agent: {...source.agent, session_id: 'short'}}, true), 'noConversation');
  assert.equal(switchBlocker({...source, switch_waiting_for: 'opencode_inbox',
    agent: {...source.agent, status: 'busy'}}, true), 'opencodePending');
  assert.equal(switchBlocker({...source, switch_qualified: false}, true), 'unavailable');
  assert.equal(switchBlocker(source, false), 'unavailable');
  assert.equal(switchBlocker({...source, kind: 'history'}, true), 'unavailable');
  assert.equal(switchBlocker(null, true), 'unavailable');
  assert.equal(switchBlocker({...source, account: null, agent: {...source.agent, type: 'pi'},
    default_context_revision: revision}, true), 'unavailable');
  for (const changed of [{}, {kind: 'history'}, {created: null}, {switch_qualified: false}, {id: 'a b'},
    {agent: {...source.agent, status: 'busy'}}, {agent: {...source.agent, pid: null}},
    {agent: {...source.agent, started: 0}}, {agent: {...source.agent, session_id: null}},
    {agent: null}, {account_context_revision: null}]) {
    const session = {...source, ...changed};
    assert.equal(switchBlocker(session, true) === null, switchSource(session, true) !== null, JSON.stringify(changed));
  }
});

test('active switches require a fresh interrupt choice without weakening identity checks', () => {
  for (const type of ['claude', 'codex', 'pi']) for (const status of ['busy', 'waiting', 'error']) {
    const active = {...source, agent: {...source.agent, type, status}};
    const choice = switchSource(active, true)!;
    assert.equal(choice.interrupt, true);
    assert.ok(!sameSwitchSource(choice, {...active, agent: {...active.agent, status: 'idle'}}));
    for (const change of [{foreground: false}, {pid: null}, {session_id: null}])
      assert.equal(switchSource({...active, agent: {...active.agent, ...change}}, true), null);
  }
  assert.equal(switchSource({...source, agent: {...source.agent, type: 'opencode',
    session_id: 'ses_validConversation', status: 'busy'}}, true), null);
});
