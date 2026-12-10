// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The owner's consent to an agent's session request (create, restart, switch_account, settings).
// A page the owner cannot see must not claim the request, and a dialog that ends without an answer
// must never be recorded as a refusal: only an explicit "No" rejects. (Session-Mesh#615)
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {createAgentMailConsentPrompt, createSessionRequestGate, setTranslator} from '../static/pane-actions.ts';
import {FakeDialog, settle} from './helpers/fake-dialog.ts';

setTranslator((key) => key);

const pending = (id: string) => ({id, action: 'create', state: 'pending', preset: 'codex', model: null, source: {id: 'agent'}});

/** The real in-page dialog behind the gate, over one fake dialog. */
function world(options: {canAsk?: () => boolean; now?: () => number} = {}) {
  const dialog = new FakeDialog();
  const prompt = createAgentMailConsentPrompt<{id: string; description: string}>(
    dialog as unknown as HTMLDialogElement,
    {blocked: () => false, describe: ask => { dialog.shows = ask.id; }});
  const claims: string[] = [];
  const decided: string[] = [];
  const notices: string[] = [];
  const gate = createSessionRequestGate({
    canAsk: options.canAsk ?? (() => true),
    choose: prompt.choose,
    withdraw: prompt.withdraw,
    claim: async (id) => { claims.push(id); return {kind: 'claimed', claimNonce: 'n'.repeat(32)}; },
    decide: async (id, approve) => { decided.push(`${id}:${approve ? 'approve' : 'reject'}`); return 'settled'; },
    notify: message => { notices.push(message); },
    now: options.now ?? (() => 0),
    deferMs: 1000,
  });
  return {dialog, gate, claims, decided, notices};
}

describe('session request consent', () => {
  test('a page the owner cannot see does not claim, and claims once it can', async () => {
    let visible = false;
    const {dialog, gate, claims, decided} = world({canAsk: () => visible});
    await gate.consider([pending('r1')]);
    assert.deepEqual([claims, decided, dialog.open], [[], [], false]);
    visible = true;
    const asked = gate.reconsider();
    await settle();
    assert.deepEqual([claims, dialog.open], [['r1'], true]);
    dialog.click('yes');
    await asked;
    assert.deepEqual(decided, ['r1:approve']);
  });

  test('a dismissed dialog (Escape) decides nothing and asks again later', async () => {
    let clock = 0;
    const {dialog, gate, claims, decided} = world({now: () => clock});
    const first = gate.consider([pending('r1')]);
    await settle();
    dialog.escape();
    await first;
    assert.deepEqual(decided, [], 'closing without an answer is not a refusal');
    await gate.consider([pending('r1')]);
    assert.deepEqual([claims.length, dialog.open], [1, false], 'not asked again before the deferral ends');
    clock = 1000;
    const second = gate.consider([pending('r1')]);
    await settle();
    assert.deepEqual([claims.length, dialog.open], [2, true]);
    dialog.click('yes');
    await second;
    assert.deepEqual(decided, ['r1:approve']);
  });

  test('"Later" decides nothing', async () => {
    const {dialog, gate, decided} = world();
    const done = gate.consider([pending('r1')]);
    await settle();
    dialog.click('later');
    await done;
    assert.deepEqual(decided, []);
  });

  test('a dialog that cannot open decides nothing', async () => {
    const dialog = new FakeDialog();
    const decided: string[] = [];
    const gate = createSessionRequestGate({
      canAsk: () => true,
      choose: async () => null,
      claim: async () => ({kind: 'claimed', claimNonce: 'n'.repeat(32)}),
      decide: async (id, approve) => { decided.push(`${id}:${approve}`); return 'settled'; },
      notify: () => {},
    });
    await gate.consider([pending('r1')]);
    assert.deepEqual([decided, dialog.open], [[], false]);
  });

  test('only an explicit "No" rejects', async () => {
    const {dialog, gate, decided} = world();
    const done = gate.consider([pending('r1')]);
    await settle();
    dialog.click('no');
    await done;
    assert.deepEqual(decided, ['r1:reject']);
  });

  test('an explicit "Yes" approves', async () => {
    const {dialog, gate, decided} = world();
    const done = gate.consider([pending('r1')]);
    await settle();
    dialog.click('yes');
    await done;
    assert.deepEqual(decided, ['r1:approve']);
  });

  test('a request withdrawn while shown closes the dialog, says so and decides nothing', async () => {
    const {dialog, gate, decided, notices} = world();
    const done = gate.consider([pending('r1')]);
    await settle();
    assert.equal(dialog.open, true);
    void gate.consider([]);
    await done;
    assert.equal(dialog.open, false);
    assert.deepEqual(decided, []);
    assert.deepEqual(notices, ['paneActions.sessionRequest.withdrawn']);
    await gate.consider([pending('r1')]);
    assert.equal(dialog.open, false, 'a withdrawn request is not asked again');
  });

  test('a request still pending keeps its dialog open across polls', async () => {
    const {dialog, gate, claims, decided} = world();
    const done = gate.consider([pending('r1')]);
    await settle();
    await gate.consider([pending('r1')]);
    assert.deepEqual([dialog.open, claims.length], [true, 1]);
    dialog.click('no');
    await done;
    assert.deepEqual(decided, ['r1:reject']);
  });
});
