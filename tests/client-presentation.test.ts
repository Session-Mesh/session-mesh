// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {parse, newline, recovery, idleObservable, historyAddress, historySupported, historyFilterEnabled, manualResume} from '../static/client-presentation.ts';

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
