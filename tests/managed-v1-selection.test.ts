// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {managedDiagnosticCode} from '../backend/readonly-runner/managed-diagnostic.ts';
import {selectManagedV1Session} from '../backend/readonly-runner/managed-v1-selection.ts';
import type {PairingReadyHandoff} from '../backend/readonly-runner/managed-v1-proof.ts';

const session = {name: 'one', created: 12};
const selection = JSON.stringify({v: 2, t: 'select', ...session});

function fixture(queued: unknown[] = []) {
  const listeners = new Set<() => void>();
  const channel = {readyState: 'open',
    addEventListener(_type: 'close', listener: () => void) { listeners.add(listener); },
    removeEventListener(_type: 'close', listener: () => void) { listeners.delete(listener); },
    sent: [] as string[], send(value: string) { this.sent.push(value); },
    close() { this.readyState = 'closed'; for (const listener of listeners) listener(); }};
  let handler: ((event: {data: unknown}) => void) | null = null;
  const ready: PairingReadyHandoff = {handoff(next) {
    assert.equal(channel.sent.length, 1, 'inventory is published only after ready');
    handler = next;
    for (const data of queued) next({data});
  }};
  return {channel, ready, receive(data: unknown) { handler?.({data}); }};
}

test('ready handoff preserves queued exact selection', async () => {
  const f = fixture([selection]);
  assert.deepEqual(await selectManagedV1Session(f.channel, f.ready, [session]), session);
  assert.deepEqual(JSON.parse(f.channel.sent[0]!), {v: 2, t: 'inventory', sessions: [session]});
  assert.equal(f.channel.readyState, 'open');
  f.receive(selection);
  assert.equal(f.channel.readyState, 'closed');
});

test('invalid selection and timeout close channel', async () => {
  const invalid = fixture([JSON.stringify({v: 2, t: 'select', name: 'other', created: 12})]);
  await assert.rejects(selectManagedV1Session(invalid.channel, invalid.ready, [session]),
    (error: unknown) => managedDiagnosticCode(error) === 'session_selection_invalid');
  assert.equal(invalid.channel.readyState, 'closed');

  const slow = fixture();
  await assert.rejects(selectManagedV1Session(slow.channel, slow.ready, [session], 5),
    (error: unknown) => managedDiagnosticCode(error) === 'session_selection_timeout');
  assert.equal(slow.channel.readyState, 'closed');
});

test('queued extra frame or close during handoff cannot resolve selection', async () => {
  const duplicate = fixture([selection, selection]);
  await assert.rejects(selectManagedV1Session(duplicate.channel, duplicate.ready, [session]),
    /session_selection_invalid/);
  assert.equal(duplicate.channel.readyState, 'closed');

  const closed = fixture([selection]);
  const ready: PairingReadyHandoff = {handoff(next) {
    next({data: selection});
    closed.channel.close();
  }};
  await assert.rejects(selectManagedV1Session(closed.channel, ready, [session]),
    (error: unknown) => managedDiagnosticCode(error) === 'data_channel_closed');
});

test('managed diagnostics never print arbitrary selection or library text', () => {
  for (const value of ['session_selection_timeout', new Error('data_channel_closed\nextra'),
    new Error('session_selection_invalid: one'), new Error('other'), null])
    assert.equal(managedDiagnosticCode(value), 'library_error');
  assert.equal(managedDiagnosticCode(new Error('pty_inventory_timeout')), 'pty_inventory_timeout');
});

test('a channel closed before selection reports the precondition failure without sending inventory', async () => {
  const f = fixture();
  f.channel.close();
  await assert.rejects(selectManagedV1Session(f.channel, f.ready, [session]),
    (error: unknown) => managedDiagnosticCode(error) === 'pairing_selection_invalid');
  assert.equal(f.channel.sent.length, 0);
});
