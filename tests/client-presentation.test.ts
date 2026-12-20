// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import * as Presentation from '../static/client-presentation.ts';
import {parse, newline, recovery, idleObservable, historyAddress, historySupported, historyFilterEnabled, manualResume,
  presetOwner, defaultAccount, aliasAvailable, aliasLabel, managedProfile, accountLoadRequired, noticeMessage} from '../static/client-presentation.ts';

test('saved history addresses retain bounded client and conversation identities independently of support metadata', () => {
  for (const [agent, id] of [
    ['opencode', 'ses_2f8a9c1d4e7bAbCdEfGh'], ['fixture-cli', 'run_1234'],
    ['constructor', '12345678'], ['a'.repeat(32), 'a'.repeat(64)],
  ]) assert.deepEqual(historyAddress(`h:${agent}:${id}`), {agent, id});
  for (const value of [undefined, null, {}, 's1', 'h:codex:1234567', 'h:codex:_1234567',
    'h:Codex:12345678', 'h:-cli:12345678', 'h:cli_name:12345678',
    `h:${'a'.repeat(33)}:12345678`, `h:cli:${'a'.repeat(65)}`,
    'h:cli:12345678\n', 'h:cli:12345678\r', 'h:cli:12345678:other',
    'h:cli:../../etc', 'h:cli:1234 678', 'h:cli:１２３４５６７８']) {
    assert.equal(historyAddress(value), null);
  }
});

const declaration = (name = 'fixture-cli', mode = 'line-feed', operation: string | null = 'fullscreen-mouse') => ({name,
  activity: {idle_support: 'observable'}, terminal: {newline: mode,
    scroll_recovery: operation === null ? null : {operation, text: {menu: 'fixture.menu', mobile: 'fixture.mobile',
      replaced: 'fixture.replaced', restored: 'fixture.restored'}}}});
const wire = (...clients: unknown[]) => ({version: 1, clients});
const session = (type = 'fixture-cli', foreground: unknown = true) => ({kind: 'mesh', agent: {type, foreground}});

test('normalized catalogues compare equal across clones and client order, while policy changes do not', () => {
  const first = wire(declaration(), declaration('second-cli'));
  const a = parse(first), clone = parse(structuredClone(first));
  assert.ok(a); assert.ok(clone);
  assert.equal(Presentation.sameCatalogue(a, clone), true);
  assert.equal(Presentation.sameCatalogue(a, parse(wire(...first.clients.toReversed()))), true);
  assert.equal(Presentation.sameCatalogue(null, null), true);
  assert.equal(Presentation.sameCatalogue(a, null), false);
  assert.equal(Presentation.sameCatalogue(null, a), false);
  assert.equal(Presentation.sameCatalogue(a, parse(wire(declaration()))), false);
  assert.equal(Presentation.sameCatalogue(a, parse(wire(declaration('fixture-cli', 'ordinary'), declaration('second-cli')))), false);
});

test('mailbox offers are immutable, optional v1 presentation declarations', () => {
  const source = {...declaration(), mailbox: {owner_panel: true}};
  const catalogue = parse(wire(source, {...declaration('other-cli'), mailbox: {owner_panel: false}}, declaration('old-cli')));
  assert.ok(catalogue);
  assert.deepEqual(catalogue.get('fixture-cli')?.mailbox, {ownerPanel: true});
  assert.deepEqual(catalogue.get('other-cli')?.mailbox, {ownerPanel: false});
  assert.equal(catalogue.get('old-cli')?.mailbox, undefined);
  assert.ok(Object.isFrozen(catalogue.get('fixture-cli')?.mailbox));
  source.mailbox.owner_panel = false;
  assert.equal(catalogue.get('fixture-cli')?.mailbox?.ownerPanel, true);
  for (const mailbox of [null, [], {}, {owner_panel: null}, {owner_panel: 1}, {owner_panel: 'true'},
    Object.create({owner_panel: true})]) {
    const invalid = parse(wire({...declaration(), mailbox}));
    assert.equal(invalid, null, JSON.stringify(mailbox));
    assert.equal(newline(invalid, session()), '\x1b\r', 'invalid catalogue clears other specialized policy too');
  }
});

test('owned startup notices are immutable explanations independent of discovered agent policy', () => {
  const notices = [{code: 'fixture-startup-unavailable', message_key: 'fixture.startupUnavailable'}];
  const catalogue = parse(wire({...declaration(), observation: {notices}}));
  assert.ok(catalogue);
  assert.equal(noticeMessage(catalogue, notices[0]!.code), 'fixture.startupUnavailable');
  notices[0]!.message_key = 'fixture.changed'; notices.push({...notices[0]!, code: 'fixture-other'});
  assert.equal(noticeMessage(catalogue, 'fixture-startup-unavailable'), 'fixture.startupUnavailable');
  assert.equal(noticeMessage(catalogue, 'fixture-other'), null);
  assert.equal(noticeMessage(catalogue, 'opencode-unreadable'), null, 'no builtin code inference');
  assert.equal(noticeMessage(null, 'fixture-startup-unavailable'), null);
  assert.ok(Object.isFrozen(catalogue.get('fixture-cli')!.observation!.notices[0]));
  assert.equal(recovery(catalogue, {kind: 'mesh', agent: null, notice: 'fixture-startup-unavailable'}), null);
  assert.ok(parse(wire(declaration())), 'old v1 without notice metadata remains readable');
  assert.ok(parse(wire({...declaration(), observation: {notices: []}})));
});

test('malformed or multiply owned notices invalidate the entire capability snapshot', () => {
  const notice = {code: 'fixture-notice', message_key: 'fixture.notice'};
  for (const observation of [null, [], {}, {notices: null}, {notices: [null]},
    ...['', 'Notice', '0notice', 'notice_key', 'notice\n', 'x'.repeat(65)].map(code => ({notices: [{...notice, code}]})),
    ...['', 'fixture key', 'fixture.key\n', 'x'.repeat(129)].map(message_key => ({notices: [{...notice, message_key}]})),
    {notices: [notice, notice]}]) {
    assert.equal(parse(wire({...declaration(), observation})), null, JSON.stringify(observation));
  }
  assert.equal(parse(wire({...declaration(), observation: {notices: [notice]}},
    {...declaration('other-cli'), observation: {notices: [notice]}})), null, 'ownership is globally unique');
});

const accountDeclaration = (name = 'fixture-cli', mode = 'configuration', backend = 'fixture-v2') => ({
  ...declaration(name), presets: [name, `${name}-alternate`],
  account: {profile_policy: {mode, backend, label: 'Fixture display'}, managed_launch: true},
});

test('optional account declarations snapshot presets and all policy modes without builtin inference', () => {
  for (const mode of ['configuration', 'prepared', 'receipt']) {
    const source = accountDeclaration('independent-cli', mode);
    const catalogue = parse(wire(source));
    assert.ok(catalogue);
    assert.equal(presetOwner(catalogue, 'independent-cli-alternate')?.name, 'independent-cli');
    assert.equal(presetOwner(catalogue, 'codex'), undefined);
    assert.equal(defaultAccount(catalogue, {kind: 'mesh', known_agent: 'independent-cli'}), mode === 'configuration');
    assert.equal(defaultAccount(catalogue, {kind: 'external', agent: {type: 'independent-cli'}}), false);
    assert.equal(defaultAccount(catalogue, {kind: 'mesh', known_agent: 'independent-cli', agent: {type: 'unknown'}}), false);
    source.presets.push('late-preset'); source.account.profile_policy.label = 'Changed';
    assert.equal(presetOwner(catalogue, 'late-preset'), undefined);
    assert.equal(catalogue.get('independent-cli')?.account?.profilePolicy?.label, 'Fixture display');
    assert.ok(Object.isFrozen(catalogue.get('independent-cli')?.presets));
    assert.ok(Object.isFrozen(catalogue.get('independent-cli')?.account?.profilePolicy));
  }
  const older = parse(wire(declaration('claude')));
  assert.ok(older);
  assert.equal(older.get('claude')?.account, undefined);
  assert.equal(defaultAccount(older, {kind: 'mesh', known_agent: 'claude'}), false);
  const none = parse(wire({...accountDeclaration(), account: {profile_policy: null, managed_launch: false}}));
  assert.equal(none?.get('fixture-cli')?.account?.profilePolicy, null);
});

test('malformed recognized account or preset metadata invalidates the entire catalogue', () => {
  for (const account of [null, {}, {profile_policy: null, managed_launch: 1},
    {profile_policy: null, managed_launch: 'true'}, {profile_policy: undefined, managed_launch: false},
    ...[{mode: 'unsupported', backend: 'fixture', label: 'Fixture'}, {mode: 'prepared', backend: 'Bad', label: 'Fixture'},
      {mode: 'receipt', backend: 'fixture', label: ''}, {mode: 'configuration', backend: 'fixture', label: 'a\0b'}]
      .map(profile_policy => ({profile_policy, managed_launch: true}))]) {
    assert.equal(parse(wire({...accountDeclaration(), account})), null);
  }
  for (const presets of [null, [], ['fixture-cli', 'fixture-cli'], ['Bad'], ['fixture\n'], ['fixture\r'], [true]]) {
    assert.equal(parse(wire({...accountDeclaration(), presets})), null);
  }
  assert.equal(parse(wire(accountDeclaration(), {...accountDeclaration('other'), presets: ['fixture-cli']})), null);
  const inherited = Object.create({managed_launch: true}); inherited.profile_policy = null;
  assert.equal(parse(wire({...accountDeclaration(), account: inherited})), null);
});

test('existing profile modes retain their backend labels and configuration-only default badges', () => {
  const facts = [
    ['claude', 'configuration', 'claude', 'Claude'], ['codex', 'configuration', 'codex', 'Codex'],
    ['opencode', 'receipt', 'opencode-v2', 'OpenCode'], ['pi', 'prepared', 'pi', 'Pi'],
  ] as const;
  const catalogue = parse(wire(...facts.map(([name, mode, backend, label]) => ({...accountDeclaration(name, mode, backend),
    account: {profile_policy: {mode, backend, label}, managed_launch: name === 'codex'}})),
  ...['agy', 'copilot', 'gemini', 'vibe'].map(name => ({...declaration(name), presets: [name],
    account: {profile_policy: null, managed_launch: false}}))));
  assert.ok(catalogue);
  for (const [name, mode, backend, label] of facts) {
    assert.equal(defaultAccount(catalogue, {kind: 'mesh', known_agent: name}), mode === 'configuration');
    assert.equal(aliasAvailable(catalogue, name, {[name]: true}), true);
    assert.equal(aliasLabel(catalogue, name, {label: 'Fallback', backend_labels: {[backend]: label}}), label);
  }
  for (const name of ['agy', 'copilot', 'gemini', 'vibe']) {
    assert.equal(defaultAccount(catalogue, {kind: 'mesh', known_agent: name}), false);
    assert.equal(aliasAvailable(catalogue, name, {[name]: true}), false);
  }
  const constructor = parse(wire(accountDeclaration('constructor')));
  assert.equal(aliasAvailable(constructor, 'constructor', {}), false, 'Object.prototype is not an alias capability');
  assert.equal(aliasAvailable(constructor, 'constructor', {constructor: true}), true);
});

test('alias availability uses own strict booleans and declared backend labels', () => {
  const catalogue = parse(wire(accountDeclaration()));
  const alias = {id: 'work', label: 'Generic', 'fixture-cli': true,
    backend_labels: {'fixture-v2': 'Backend display', 'fixture-cli': 'Wrong backend'}};
  assert.equal(aliasAvailable(catalogue, 'fixture-cli-alternate', alias), true);
  assert.equal(aliasLabel(catalogue, 'fixture-cli-alternate', alias), 'Backend display');
  for (const value of [false, 1, 'true', {}, undefined]) {
    assert.equal(aliasAvailable(catalogue, 'fixture-cli', {...alias, 'fixture-cli': value}), false);
  }
  assert.equal(aliasAvailable(catalogue, 'fixture-cli', Object.create(alias)), false);
  assert.equal(aliasLabel(catalogue, 'fixture-cli', {...alias, backend_labels: Object.create(alias.backend_labels)}), 'Generic');
  assert.equal(aliasAvailable(null, 'fixture-cli', alias), false);
  assert.equal(aliasAvailable(parse(wire(declaration())), 'fixture-cli', alias), false);
});

test('managed launches intersect canonical name, declared presets, policy backend and strict current offer facts', () => {
  const source = accountDeclaration('independent-cli');
  const catalogue = parse(wire(source));
  const offer = {backend: 'fixture-v2', id: `p-${'a'.repeat(16)}`, context_revision: 'b'.repeat(64),
    managed: true, enabled: true, label: 'Managed', roots: {config: '/private'}};
  assert.deepEqual(managedProfile(catalogue, 'independent-cli', offer),
    {backend: offer.backend, id: offer.id, context_revision: offer.context_revision});
  assert.equal(managedProfile(catalogue, 'independent-cli-alternate', offer), null);
  for (const change of [{backend: 'codex'}, {enabled: 1}, {managed: 'true'}, {id: 'p-123'},
    {context_revision: 'b'.repeat(64) + '\n'}, {label: undefined}]) {
    assert.equal(managedProfile(catalogue, 'independent-cli', {...offer, ...change}), null);
  }
  assert.equal(managedProfile(catalogue, 'independent-cli', Object.create(offer)), null);
  assert.equal(managedProfile(parse(wire({...source, presets: ['independent-cli-alternate']})), 'independent-cli', offer), null);
  assert.equal(managedProfile(parse(wire({...source, account: {...source.account, managed_launch: false}})), 'independent-cli', offer), null);
  assert.equal(managedProfile(null, 'independent-cli', offer), null);
  const codex = parse(wire({...accountDeclaration('codex', 'configuration', 'codex'), presets: ['codex', 'codex-yolo']}));
  assert.ok(managedProfile(codex, 'codex', {...offer, backend: 'codex'}));
  assert.equal(managedProfile(codex, 'codex-yolo', {...offer, backend: 'codex'}), null);
});

test('prepared defaults may precede alias discovery but remembered and selected identities always wait', () => {
  for (const mode of ['configuration', 'prepared', 'receipt']) {
    const catalogue = parse(wire(accountDeclaration('independent-cli', mode)));
    assert.equal(accountLoadRequired(catalogue, 'independent-cli', '', ''), mode !== 'prepared');
    assert.equal(accountLoadRequired(catalogue, 'independent-cli', 'work', ''), true);
    assert.equal(accountLoadRequired(catalogue, 'independent-cli', '', 'work'), true);
    assert.equal(accountLoadRequired(catalogue, 'independent-cli', 'managed:fixture-v2:p-123', ''), true);
  }
  assert.equal(accountLoadRequired(null, 'independent-cli', '', ''), true);
  assert.equal(accountLoadRequired(parse(wire({...accountDeclaration(), account: {profile_policy: null, managed_launch: false}})),
    'fixture-cli', '', ''), false);
});

test('history filter preferences retain old choices and distinguish client names from exec/live options', () => {
  const choices = {claude: false, codex: true, exec: false, live: false, 'agent:fixture-cli': false};
  assert.equal(historyFilterEnabled(choices, 'claude'), false);
  assert.equal(historyFilterEnabled(choices, 'codex'), true);
  assert.equal(historyFilterEnabled(choices, 'fixture-cli'), false);
  assert.equal(historyFilterEnabled({...choices, 'agent:claude': true}, 'claude'), true);
  for (const name of ['exec', 'live', 'new-cli', 'constructor']) assert.equal(historyFilterEnabled(choices, name), true);
  assert.equal(historyFilterEnabled({'agent:exec': false}, 'exec'), false);
  assert.equal(historyFilterEnabled(Object.create({claude: false}), 'claude'), true);
  assert.equal(historyFilterEnabled(null, 'fixture-cli'), true);
  assert.equal(historyFilterEnabled({}, '__proto__'), false);
  assert.deepEqual(choices, {claude: false, codex: true, exec: false, live: false, 'agent:fixture-cli': false},
    'reading does not erase or migrate saved choices');
});

test('history declarations preserve manual argv, explicit support and immutable snapshots', () => {
  const source = {...declaration(), history: {support: 'supported', manual_resume: [
    {literal: 'fixture command'}, {literal: ''}, {conversation_prefix: '--resume='},
  ]}};
  const catalogue = parse(wire(source,
    {...declaration('unavailable-cli'), history: {support: 'unavailable', manual_resume: [{literal: 'other'}, {conversation: true}]}},
    {...declaration('unknown-cli'), history: {support: 'unknown', manual_resume: null}},
    {...declaration('without-command'), history: {support: 'supported', manual_resume: null}}, declaration('old-v1-cli')));
  assert.ok(catalogue);
  assert.equal(historySupported(catalogue, 'fixture-cli'), true);
  assert.deepEqual(manualResume(catalogue, 'fixture-cli', 'run_1234'), ['fixture command', '', '--resume=run_1234']);
  source.history.manual_resume[0].literal = 'changed';
  assert.equal(manualResume(catalogue, 'fixture-cli', 'run_1234')?.[0], 'fixture command');
  assert.equal(Object.isFrozen(catalogue.get('fixture-cli')?.history?.manualResume?.[0]), true);
  assert.equal(Object.isFrozen(catalogue.values()), true);
  assert.equal(catalogue.values().length, 5);
  for (const name of ['unavailable-cli', 'unknown-cli', 'old-v1-cli', 'absent']) {
    assert.equal(historySupported(catalogue, name), false);
    assert.equal(manualResume(catalogue, name, 'run_1234'), null);
  }
  assert.equal(historySupported(catalogue, 'without-command'), true);
  assert.equal(manualResume(catalogue, 'without-command', 'run_1234'), null);
  assert.equal(manualResume(catalogue, 'fixture-cli', '--unsafe'), null);
  assert.equal(manualResume(null, 'fixture-cli', 'run_1234'), null);
  assert.equal(newline(catalogue, session('old-v1-cli')), '\n', 'missing new metadata preserves old v1 terminal policy');
});

test('malformed history metadata invalidates the whole catalogue without retaining terminal overrides', () => {
  const literal = {literal: 'fixture-cli'}, conversation = {conversation: true};
  const invalidTemplates = [undefined, [], [literal], [conversation, literal],
    [literal, conversation, conversation], [literal, {conversation: false}], [literal, {conversation_prefix: ''}],
    [{literal: ''}, conversation], [{literal: 'a\0b'}, conversation], [{literal: 'é'.repeat(2049)}, conversation],
    [literal, {literal: 'x', conversation: true}], [literal, {arbitrary: 'x'}],
    [literal, ...Array.from({length: 63}, () => ({literal: 'x'})), conversation]];
  for (const history of [null, {}, {support: true, manual_resume: null},
    ...invalidTemplates.map(manual_resume => ({support: 'supported', manual_resume}))]) {
    const catalogue = parse(wire({...declaration(), history}));
    assert.equal(catalogue, null);
    assert.equal(newline(catalogue, session()), '\x1b\r');
    assert.equal(historySupported(catalogue, 'fixture-cli'), false);
  }
  assert.ok(parse(wire({...declaration(), history: {support: 'supported',
    manual_resume: [{literal: 'é'.repeat(2048)}, conversation]}})), 'literal limit counts UTF-8 bytes');
});

test('v1 snapshots independent declarations without builtin name inference', () => {
  const source = declaration();
  const catalogue = parse(wire(source, declaration('constructor'), declaration('tostring', 'ordinary', null)));
  assert.ok(catalogue);
  assert.equal(newline(catalogue, session()), '\n');
  assert.equal(idleObservable(catalogue, 'fixture-cli'), true);
  assert.equal(catalogue.get('constructor')?.name, 'constructor');
  assert.equal(catalogue.get('toString'), undefined);
  assert.equal(recovery(catalogue, session())?.text.menu, 'fixture.menu');
  source.terminal.newline = 'ordinary';
  source.terminal.scroll_recovery!.text.menu = 'changed';
  assert.equal(newline(catalogue, session()), '\n');
  assert.equal(recovery(catalogue, session())?.text.menu, 'fixture.menu');
  assert.equal(Object.isFrozen(catalogue.get('fixture-cli')?.recovery?.text), true);
  assert.equal(newline(catalogue, session('codex')), '\x1b\r');
  assert.equal(recovery(catalogue, session('unknown-client')), null);
});

test('malformed, missing, duplicate and unsupported metadata close the complete catalogue', () => {
  for (const value of [undefined, null, {}, [], wire(null), {version: 2, clients: []},
    wire(declaration(), declaration()), wire({...declaration(), name: '__proto__'}),
    wire({...declaration(), name: 'fixture-cli\n'}),
    wire({...declaration(), activity: {idle_support: true}}), wire(declaration('x', 'unsupported')),
    wire(declaration('x', 'ordinary', 'arbitrary-script')),
    wire({...declaration(), terminal: {newline: 'ordinary'}}),
    wire({...declaration(), terminal: {newline: 'ordinary', scroll_recovery: {operation: 'fullscreen-mouse', text: {}}}}),
    wire({...declaration(), terminal: {newline: 'ordinary', scroll_recovery: {operation: 'fullscreen-mouse',
      text: {menu: 'fixture.menu\n', mobile: 'fixture.mobile', replaced: 'fixture.replaced', restored: 'fixture.restored'}}}}),
    Object.create({version: 1, clients: []})]) {
    assert.equal(parse(value), null);
    assert.equal(newline(parse(value), session('codex')), '\x1b\r');
    assert.equal(recovery(parse(value), session()), null);
  }
  const throwing = {get version() { throw Error('adapter getter'); }};
  assert.equal(parse(throwing), null);
  const first = parse(wire(declaration()));
  assert.equal(newline(first, session()), '\n');
  const second = parse(wire(declaration('another', 'ordinary', null)));
  assert.equal(second?.get('fixture-cli'), undefined, 'replacement is not a union');
  assert.equal(recovery(second, session()), null);
  assert.ok(parse(wire()), 'empty registry is valid');
  const replaced = parse(null);
  assert.equal(newline(replaced, session()), '\x1b\r', 'invalid replacement clears LF override');
});

test('newline preserves type-only selection and generic fallback, recovery keeps foreground and kind', () => {
  const catalogue = parse(wire(declaration('codex'), declaration('fixture-cli', 'ordinary', 'raw-scrollback-on')));
  for (const foreground of [true, false, undefined]) {
    assert.equal(newline(catalogue, session('codex', foreground)), '\n');
    assert.equal(newline(catalogue, session('fixture-cli', foreground)), '\x1b\r');
  }
  assert.equal(newline(catalogue, {agent: {type: 'codex'}}), '\n', 'no new kind or PID requirement');
  for (const row of [null, {}, {known_agent: 'codex'}, session('unknown'), {agent: null}])
    assert.equal(newline(catalogue, row), '\x1b\r');
  assert.equal(recovery(catalogue, session('fixture-cli'))?.operation, 'raw-scrollback-on');
  for (const row of [session('fixture-cli', false), {kind: 'mesh', agent: {type: 'fixture-cli'}},
    {...session('fixture-cli'), kind: 'external'}, {kind: 'mesh', known_agent: 'fixture-cli'}])
    assert.equal(recovery(catalogue, row), null);
  assert.equal(recovery(null, session()), null);
  assert.equal(idleObservable(null, 'codex'), false);
});

test('session presentation keeps the exact name searchable alongside the displayed title', () => {
  const row = {name: 'shell-2', label: 'Docs', agent: 'Codex', folder: 'Notes', directory: 'src', project: 'Build'};
  assert.equal(Presentation.sessionTitle(row), 'Docs');
  assert.equal(Presentation.sessionTitle({name: row.name}), 'shell-2');
  assert.equal(Presentation.sessionLocation(row), 'shell-2 · src');
  assert.equal(Presentation.sessionLocation({name: row.name}), 'shell-2');
  const search = Presentation.sessionSearch(row, ['Alias', 'Prompt']);
  for (const word of ['shell-2', 'docs', 'codex', 'notes', 'src', 'build', 'alias', 'prompt'])
    assert.ok(search.includes(word), word);
});
