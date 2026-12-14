// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {ManagedV1Console} from '../backend/readonly-runner/managed-v1-console.ts';
import type {LocalPairingProvider} from '../backend/readonly-runner/local-pairing-provider.ts';

const scope = {account: 'account', registration: 'registration', runner: 'runner'};
const text = {inviteHint: 'Invite', invitation: 'Invitation', consent: 'Consent', denied: 'Denied',
  account: 'Account', registration: 'Registration', runner: 'Runner', fingerprint: 'Browser SHA-256',
  challenge: 'Challenge', attempt: 'Attempt', interactiveConsent: 'Allow typing and resizing',
  session: 'Session', incarnation: 'Incarnation'};
const bytes = (value: number) => Uint8Array.from({length: 32}, () => value);
const request = {...scope, browserFingerprint: bytes(1), pairingChallenge: bytes(2), expiresAtSeconds: 100};

function fixture(tty = true, nowSeconds = () => 1) {
  const input = new PassThrough();
  const reader = createInterface({input});
  let written = '', closed = false;
  const console = new ManagedV1Console({isTTY: tty, lines: reader,
    write: value => { written += value; }, close: () => { closed = true; reader.close(); input.destroy(); }},
  scope, text, nowSeconds);
  const provider = {createInvitation: async (registration: string, runner: string) => {
    assert.equal(registration, scope.registration);
    assert.equal(runner, scope.runner);
    return '{"invite":1}';
  }, hasActiveApproval: async () => false, authorize: async () => null} satisfies LocalPairingProvider;
  console.setProvider(provider);
  const running = console.run();
  return {console, input, running, get written() { return written; }, get closed() { return closed; }};
}

async function until(check: () => boolean) {
  for (let n = 0; n < 100 && !check(); n++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(check());
}

test('one-use invitation and explicit local command approve only the shown tuple', async () => {
  const f = fixture();
  f.input.write('invite\n');
  await until(() => f.written.includes('{"invite":1}'));
  assert.equal(await f.console.confirm({...request, runner: 'other'}), false);
  const pending = f.console.confirm(request);
  await until(() => /approve [0-9a-f]{16}/.test(f.written));
  f.input.write('approve\n');
  const command = /approve [0-9a-f]{16}/.exec(f.written)![0];
  f.input.write(`${command}\n`);
  assert.equal(await pending, true);
  f.console.close();
  await f.running;
  assert.equal(f.closed, true);
});

test('no foreground TTY, expiry, or lost operator input can grant consent', async () => {
  assert.throws(() => new ManagedV1Console({isTTY: false,
    lines: {async *[Symbol.asyncIterator]() {}}, write: () => {}, close: () => {}},
  scope, text), /pairing_tty_required/);
  const f = fixture(true, () => 100);
  assert.equal(await f.console.confirm(request), false);
  f.console.close();
  await f.running;

  const abandoned = fixture();
  const pending = abandoned.console.confirm(request);
  abandoned.console.close();
  assert.equal(await pending, false);
  await abandoned.running;
});

test('quit during consent denies the request and closes the console', async () => {
  const f = fixture();
  const pending = f.console.confirm(request);
  await until(() => /approve [0-9a-f]{16}/.test(f.written));
  f.input.write('quit\n');
  assert.equal(await pending, false);
  await f.running;
  assert.equal(f.closed, true);
});

test('unanswered consent expires; stale approval cannot approve a later request', async () => {
  const f = fixture(true, () => 1.999);
  const expired = f.console.confirm({...request, expiresAtSeconds: 2});
  await until(() => /approve [0-9a-f]{16}/.test(f.written));
  const stale = /approve [0-9a-f]{16}/.exec(f.written)![0];
  assert.equal(await expired, false);
  const fresh = f.console.confirm(request);
  await until(() => (f.written.match(/approve [0-9a-f]{16}/g) ?? []).length === 2);
  f.input.write(`${stale}\n`);
  const current = (f.written.match(/approve [0-9a-f]{16}/g) ?? [])[1]!;
  assert.notEqual(current, stale);
  f.input.write(`${current}\n`);
  assert.equal(await fresh, true);
  f.console.close(); await f.running;
});

test('deny frees the next request; close wins over queued approval', async () => {
  const f = fixture();
  const denied = f.console.confirm(request);
  f.input.write('deny\n');
  assert.equal(await denied, false);
  const pending = f.console.confirm(request);
  await until(() => (f.written.match(/approve [0-9a-f]{16}/g) ?? []).length === 2);
  const command = (f.written.match(/approve [0-9a-f]{16}/g) ?? [])[1]!;
  f.input.write(`${command}\n`);
  f.console.close();
  assert.equal(await pending, false);
  await f.running;
});

test('scope labels with terminal control characters cannot be displayed', () => {
  assert.throws(() => new ManagedV1Console({isTTY: true,
    lines: {async *[Symbol.asyncIterator]() {}}, write: () => {}, close: () => {}},
  {...scope, account: 'account\x1b[2J'}, text), /pairing_scope_invalid/);
});

test('a late invitation result cannot print after closing the console', async () => {
  let release!: (value: string) => void;
  const input = new PassThrough();
  const reader = createInterface({input});
  let written = '';
  const console = new ManagedV1Console({isTTY: true, lines: reader,
    write: value => { written += value; }, close: () => { reader.close(); input.destroy(); }}, scope, text);
  console.setProvider({createInvitation: () => new Promise(resolve => { release = resolve; }),
    hasActiveApproval: async () => false, authorize: async () => null});
  const running = console.run();
  input.write('invite\n');
  await until(() => release !== undefined);
  console.close();
  release('{"invite":1}');
  await running;
  assert.equal(written.includes('{"invite":1}'), false);
});

test('interactive control needs a separate exact TTY approval and closes with the console', async () => {
  const f = fixture();
  const request = {name: 'one', created: 12, browserFingerprint: bytes(3)};
  assert.equal(await f.console.confirmInteractive({...request, name: 'bad\x1b[2J'}), false);
  const pending = f.console.confirmInteractive(request);
  await until(() => /control [0-9a-f]{16}/.test(f.written));
  assert.match(f.written, /Allow typing and resizing/);
  assert.match(f.written, /Session: one/);
  assert.match(f.written, /Incarnation: 12/);
  f.input.write('approve\n');
  assert.equal(f.written.includes('control '), true);
  const command = /control [0-9a-f]{16}/.exec(f.written)![0];
  f.input.write(`${command}\n`);
  assert.equal(await pending, true);
  const abandoned = f.console.confirmInteractive(request);
  f.console.close();
  assert.equal(await abandoned, false);
  await f.running;
});
