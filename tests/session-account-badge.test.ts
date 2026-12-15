// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';

const source = fs.readFileSync(new URL('../static/app.js', import.meta.url), 'utf8');
const start = source.indexOf('const accountLabel =');
const end = source.indexOf('\nfunction ', source.indexOf('\nfunction showAccountBadge', start) + 1);
assert.ok(start >= 0 && end > start, 'account badge functions exist');
const sandbox: any = {
  TextEncoder,
  meshContext: {storagePrefix: 'mesh'},
  data: {mesh: []},
  store: {get: (_key: string, fallback: unknown) => fallback, set: () => {}},
  t: (key: string, vars?: {label: string}) => ({
    'list.accountDefault': 'Mesh default',
    'list.accountDefaultTitle': 'No alias recorded; login unverified.',
    'list.accountTitle': `Account: ${vars?.label}`,
  } as Record<string, string>)[key],
  esc: (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
};
// Account facts projected by the eight native declarations. The real parser
// consumes the wire shape; no name-based default predicate is substituted.
const declaration = (name: string, mode: string | null, backend = name, label = name) => ({name,
  activity: {idle_support: 'unavailable'}, terminal: {newline: 'ordinary', scroll_recovery: null},
  presets: name === 'codex' ? ['codex', 'codex-yolo'] : [name],
  account: {profile_policy: mode === null ? null : {mode, backend, label}, managed_launch: name === 'codex'}});
const nativeDeclarations = [
  declaration('claude', 'configuration', 'claude', 'Claude'),
  declaration('codex', 'configuration', 'codex', 'Codex'),
  declaration('opencode', 'receipt', 'opencode-v2', 'OpenCode'),
  declaration('agy', null), declaration('copilot', null), declaration('gemini', null),
  declaration('pi', 'prepared', 'pi', 'Pi'), declaration('vibe', null),
];
vm.runInNewContext(fs.readFileSync(new URL('../static/pane-actions.js', import.meta.url), 'utf8'), sandbox);
sandbox.ClientPresentation = sandbox.MeshPaneActions.clientPresentation;
sandbox.clientCatalogue = sandbox.ClientPresentation.parse({version: 1, clients: nativeDeclarations});
assert.ok(sandbox.clientCatalogue, 'the real parser accepts the account declarations');
vm.runInNewContext(`${source.slice(start, end)}\nglobalThis.badge = accountBadgeHtml; globalThis.show = showAccountBadge;`, sandbox);

test('default alias badge follows declared configuration profile policy for Mesh rows', () => {
  for (const session of [{kind: 'mesh', agent: {type: 'codex'}}, {kind: 'mesh', known_agent: 'claude'}]) {
    assert.match(sandbox.badge(session), />Mesh default<\/span>/);
    assert.match(sandbox.badge(session), /login unverified/);
    const pane = {hidden: true, textContent: '', title: '', dataset: {}};
    sandbox.show(pane, session);
    assert.deepEqual(pane, {hidden: false, textContent: 'Mesh default', title: 'No alias recorded; login unverified.', dataset: {}});
  }
  for (const session of [{kind: 'external', agent: {type: 'codex'}}, {kind: 'mesh'},
    {kind: 'mesh', agent: {type: 'pi'}}, {kind: 'mesh', agent: {type: 'pi'}, known_agent: 'claude'},
    {kind: 'mesh', agent: {type: 'codex'}, account: 42}]) {
    assert.equal(sandbox.badge(session), '');
  }
});

test('all native account modes and an independent configuration declaration determine the default label', () => {
  const original = sandbox.clientCatalogue;
  try {
    for (const client of nativeDeclarations) {
      const expected = client.account.profile_policy?.mode === 'configuration';
      for (const session of [{kind: 'mesh', agent: {type: client.name}}, {kind: 'mesh', known_agent: client.name}])
        assert.equal(sandbox.badge(session).includes('Mesh default'), expected, client.name);
    }
    for (const mode of ['configuration', 'prepared', 'receipt', null]) {
      const fake = {...declaration('fixture-badge', mode, 'fixture-backend', 'Independent account'),
        terminal: {newline: 'ordinary', scroll_recovery: {operation: 'fullscreen-mouse', text: {
          menu: 'fixture.menu', mobile: 'fixture.mobile', replaced: 'fixture.replaced', restored: 'fixture.restored'}}}};
      sandbox.clientCatalogue = sandbox.ClientPresentation.parse({version: 1, clients: [fake]});
      assert.ok(sandbox.clientCatalogue);
      const provenance = {kind: 'mesh', agent: null, known_agent: fake.name};
      assert.equal(sandbox.badge(provenance).includes('Mesh default'), mode === 'configuration');
      assert.equal(sandbox.ClientPresentation.recovery(sandbox.clientCatalogue, provenance), null,
        'provenance for a label grants no terminal operation');
      assert.equal(sandbox.ClientPresentation.recovery(sandbox.clientCatalogue,
        {kind: 'mesh', agent: {type: fake.name, foreground: true}})?.operation, 'fullscreen-mouse',
      'the declared operation is selectable only with discovered foreground identity');
      assert.equal(sandbox.badge({kind: 'external', known_agent: fake.name}), '');
    }
  } finally { sandbox.clientCatalogue = original; }
});

test('absent or malformed metadata cannot invent a default or hide an explicit alias', () => {
  const original = sandbox.clientCatalogue;
  try {
    for (const metadata of [undefined, null, {version: 2, clients: []}]) {
      sandbox.clientCatalogue = sandbox.ClientPresentation.parse(metadata);
      assert.equal(sandbox.clientCatalogue, null);
      assert.equal(sandbox.badge({kind: 'mesh', known_agent: 'claude'}), '');
      const session = {kind: 'mesh', known_agent: 'claude', account: 'work', account_label: '<Work>'};
      assert.match(sandbox.badge(session), /&lt;Work>/);
      const pane = {hidden: true, textContent: '', title: '', dataset: {}};
      sandbox.show(pane, session);
      assert.equal(pane.textContent, '<Work>');
      assert.equal(pane.title, 'Account: <Work>');
    }
  } finally { sandbox.clientCatalogue = original; }
});

test('named aliases retain labels and escape markup in list and pane', () => {
  const session = {kind: 'mesh', agent: {type: 'codex'}, account: 'work', account_label: '<Work>'};
  sandbox.data.mesh = [session];
  assert.match(sandbox.badge(session), /&lt;Work>/);
  assert.doesNotMatch(sandbox.badge(session), /<Work>/);
  const pane = {hidden: true, textContent: '', title: '', dataset: {}};
  sandbox.show(pane, session);
  assert.equal(pane.textContent, '<Work>');
  assert.equal(pane.title, 'Account: <Work>');
});
