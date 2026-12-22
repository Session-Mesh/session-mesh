// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {serveConnections} from '../backend/readonly-runner/runner-credential.ts';
import {managedDiagnosticCode} from '../backend/readonly-runner/managed-diagnostic.ts';
import {ownerListed, isUnfinishedChoice, selectManagedV1Session, selectOwnerSession} from '../backend/readonly-runner/managed-v1-selection.ts';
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

test('paired inventory accepts browsing beyond the former minute but remains bounded', async () => {
  const valid = fixture([selection]);
  assert.deepEqual(await selectManagedV1Session(valid.channel, valid.ready, [session], 90_000), session);
  const invalid = fixture();
  await assert.rejects(selectManagedV1Session(invalid.channel, invalid.ready, [session], 15 * 60_000 + 1));
  assert.equal(invalid.channel.readyState, 'closed');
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

test('only a foreground listener can move past an abandoned choice after peer teardown', async () => {
  for (const mode of ['closed', 'timeout']) {
    const expected = mode === 'closed' ? 'data_channel_closed' : 'session_selection_timeout';
    const choose = async () => {
      const f = fixture();
      const p = selectManagedV1Session(f.channel, f.ready, [session], mode === 'closed' ? 10000 : 2);
      if (mode === 'closed') f.channel.close();
      await p;
    };
    const calls: string[] = [];
    const reset = () => { calls.push('reset'); };
    await assert.rejects(serveConnections(false, undefined, choose, reset),
      (e: unknown) => managedDiagnosticCode(e) === expected);
    await assert.rejects(serveConnections(true, undefined, async () => {
      try { await choose(); } finally { throw new Error('teardown'); }
    }, reset), /teardown/);
    await assert.rejects(serveConnections(true, undefined, async () => { throw new Error(expected); }, reset),
      (e: unknown) => managedDiagnosticCode(e) === expected);
    assert.equal(calls.length, 0);
    const controller = new AbortController();
    await serveConnections(true, controller.signal, async () => {
      if (calls.length) { calls.push('fresh'); controller.abort(); return; }
      try { await choose(); } finally { calls.push('closed'); }
    }, reset, e => calls.push(managedDiagnosticCode(e)));
    assert.deepEqual(calls, ['closed', expected, 'reset', 'fresh']);
  }
});

test('post-consent diagnostics distinguish peer, proof and ready failures without forwarding details', () => {
  for (const code of [
    'pairing_denied', 'pairing_peer_certificate_invalid', 'pairing_scope_invalid', 'pairing_answer_invalid',
    'pairing_local_approval_invalid', 'pairing_channel_closed', 'pairing_channel_failed',
    'pairing_proof_invalid', 'pairing_proof_cancelled', 'pairing_proof_timeout', 'pairing_proof_send_failed',
    'pairing_ready_invalid', 'pairing_handoff_invalid',
  ]) {
    assert.equal(managedDiagnosticCode(new Error(code)), code);
    assert.equal(managedDiagnosticCode(new Error(code + ': peer detail')), 'library_error');
  }
  assert.equal(managedDiagnosticCode(new Error('pairing_unknown')), 'library_error');
});

test('approval expiry closes an idle inventory and returns an unfinished choice', async () => {
  const f = fixture();
  const controller = new AbortController();
  const pending = selectManagedV1Session(f.channel, f.ready, [session], undefined, controller.signal);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => isUnfinishedChoice(error));
  assert.equal(f.channel.readyState, 'closed');
});

test('a fresh owner connection publishes the current workspace only for visible incarnations', async t => {
  const {mkdtemp, writeFile, rm} = await import('node:fs/promises');
  const dir = await mkdtemp((await import('node:os')).tmpdir() + '/mesh-menu-');
  t.after(() => rm(dir, {recursive: true, force: true}));
  const hidden = {...session, created: 11};
  const save = (file: string, value: unknown) => writeFile(dir + '/' + file, JSON.stringify(value));
  await save('sessions-snapshot.json', {live: [hidden, {...session, cwd: '/tools/src', org: {label: 'Review'}}]});
  const catalog = (title: string) => save('projects.json', {machine_id: 'here', projects: [
    {title, participations: [{id: 'p', recorded_relation: 'active', target: {kind: 'mesh', machine_id: 'here', ...session}}]},
  ]});
  await catalog('Build');
  const stop = new AbortController();
  let resets = 0;
  await serveConnections(true, stop.signal, async () => {
    const f = fixture([selection]);
    const picked = await selectOwnerSession(f.channel, f.ready, [hidden, session], {
      listed: async () => true, allowed: async () => [session], live: async () => [hidden, session],
    }, stop.signal, dir);
    assert.deepEqual(picked, session);
    assert.deepEqual(JSON.parse(f.channel.sent[0]!), {v: 3, t: 'workspace', sessions: [session],
      display: [{label: 'Review', folder: '', pinned: false, project: resets ? 'Release' : 'Build',
        directory: 'src', agent: '', rank: -1}]});
    f.channel.close();
    if (resets) stop.abort();
    else await catalog('Release');
  }, () => { ++resets; });
  assert.equal(resets, 1);
});

test('owner menu omits unlisted sessions and keeps listening after a withdrawn choice', async () => {
  const other = {name: 'other', created: 3};
  for (const change of ['list', 'file', 'incarnation']) {
    const stop = new AbortController();
    let attempts = 0, resets = 0;
    await serveConnections(true, stop.signal, async () => {
      const current = ++attempts;
      const f = fixture([selection]);
      const withdrawn = () => current === 1 && f.channel.sent.length > 0;
      try {
        const picked = await selectOwnerSession(f.channel, f.ready, [session, other], {
          listed: async row => row.name === session.name && !(withdrawn() && change === 'list'),
          allowed: async () => withdrawn() && change === 'file' ? [] : [session, other],
          live: async () => change === 'incarnation' && withdrawn() ? [{...session, created: 13}] : [session],
        });
        assert.equal(current, 2);
        assert.deepEqual(picked, session);
        stop.abort();
      } finally {
        assert.deepEqual(JSON.parse(f.channel.sent[0]!).sessions, [session]);
        if (current === 1) assert.equal(f.channel.readyState, 'closed');
      }
    }, () => { ++resets; assert.equal(resets, 1); });
    assert.equal(attempts, 2);
  }
});

test('owner selection cancellation keeps the listener available during projection and rechecks', async () => {
  for (const phase of ['before', 'project', 'allowed', 'recheck', 'live']) {
    const stop = new AbortController();
    let attempts = 0;
    await serveConnections(true, stop.signal, async () => {
      const current = ++attempts;
      assert.ok(current <= 2);
      const f = fixture([selection]), abort = new AbortController();
      const cancel = (at: string) => {
        if (phase === at && current === 1) abort.abort();
      };
      cancel('before');
      try {
        const picked = await selectOwnerSession(f.channel, f.ready, [session], {
          listed: async () => {
            cancel(f.channel.sent.length ? 'recheck' : 'project');
            if (abort.signal.aborted) throw new Error('scoped_client_aborted');
            return true;
          },
          allowed: async () => { cancel('allowed'); return [session]; },
          live: async () => { cancel('live'); return [session]; },
        }, abort.signal);
        assert.equal(current, 2);
        assert.deepEqual(picked, session);
        stop.abort();
      } finally {
        if (current === 1) {
          assert.equal(f.channel.readyState, 'closed');
          if (['before', 'project', 'allowed'].includes(phase)) assert.equal(f.channel.sent.length, 0);
        }
      }
    }, () => {});
    assert.equal(attempts, 2);
  }
});

test('owner cancellation never masks a failed proof guard or a local service error', async () => {
  for (const failure of ['guard', 'service', 'unexpected']) {
    const f = fixture([selection]), abort = new AbortController();
    const ready = {...f.ready, guardFailed: false};
    await assert.rejects(selectOwnerSession(f.channel, ready, [session], {
      listed: async () => {
        ready.guardFailed = failure === 'guard';
        if (failure !== 'unexpected') abort.abort();
        throw new Error(failure === 'service' ? 'scoped_client_unauthorized' : 'scoped_client_aborted');
      },
      allowed: async () => [session], live: async () => [session],
    }, abort.signal), (error: unknown) => error instanceof Error && !isUnfinishedChoice(error));
  }
});

test('closed channel and projection outages abandon only the current menu', async () => {
  for (const reason of ['close', 'unavailable', 'scoped_client_unavailable', 'scoped_client_timeout']) {
    const f = fixture([selection]);
    await assert.rejects(selectOwnerSession(f.channel, f.ready, [session], {
      listed: async () => {
        if (reason === 'unavailable') return ownerListed({kind: 'unavailable'});
        if (reason !== 'close') throw new Error(reason);
        f.channel.close();
        return true;
      },
      allowed: async () => assert.fail('closed choice'), live: async () => [session],
    }), isUnfinishedChoice);
    assert.equal(f.channel.readyState, 'closed');
    assert.equal(f.channel.sent.length, 0);
  }
});

test('owner projections overlap in bounded groups, preserve order and recheck the selected row', async () => {
  const f = fixture([selection]);
  const rows = [session, ...Array.from({length: 43}, (_, i) => ({name: 'other-' + i, created: i + 1}))];
  let pending = 0, peak = 0, rounds = 0;
  const checks: string[] = [];
  const selected = await selectOwnerSession(f.channel, f.ready, rows, {
    async listed(row) {
      checks.push(row.name);
      if (!pending++) rounds++;
      peak = Math.max(peak, pending);
      await new Promise(resolve => setImmediate(resolve));
      pending--;
      return row.name !== 'other-3';
    },
    allowed: async () => rows, live: async () => rows,
  });
  assert.equal(peak, 4);
  assert.equal(rounds, 12);
  assert.deepEqual(checks, [...rows, session].map(row => row.name));
  assert.deepEqual(JSON.parse(f.channel.sent[0]!).sessions, rows.filter(row => row.name !== 'other-3'));
  assert.deepEqual(selected, session);
});

test('a concurrent service refusal takes precedence over an outage and stops the next group', async () => {
  const f = fixture([selection]);
  const rows = Array.from({length: 8}, (_, i) => ({name: 'other-' + i, created: i + 1}));
  let calls = 0;
  await assert.rejects(selectOwnerSession(f.channel, f.ready, rows, {
    async listed(row) {
      calls++;
      if (row === rows[0]) throw new Error('scoped_client_timeout');
      if (row === rows[1]) throw new Error('scoped_client_unauthorized');
      return true;
    },
    allowed: async () => assert.fail('partial inventory'), live: async () => assert.fail('unexpected choice'),
  }), /scoped_client_unauthorized/);
  assert.equal(calls, 4);
  assert.equal(f.channel.sent.length, 0);
});
