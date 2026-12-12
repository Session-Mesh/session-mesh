// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The forge watch request dialog: the generic approval dialog with the buttons Refuse ("no"),
// Approve ("yes") and Later. A browser fires a dialog's `close` event in a later task; the fake
// dialog does the same.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {createForgeWatchRequestGate, createForgeWatchRequestPrompt} from '../static/pane-actions.ts';
import {FakeDialog, settle} from './helpers/fake-dialog.ts';

const ID = (n: number) => n.toString(16).padStart(32, '0');
const request = (n: number) => ({
  id: ID(n), state: 'pending' as const,
  recipient: {id: 'review', created: 123.5, agent: 'codex'},
  request: `https://github.com/example/project/pull/${n}`,
  host: 'github.com', repository: 'example/project', number: n, created: 1797070000.5,
});

function promptOn(blocked = false) {
  const dialog = new FakeDialog();
  const notices: string[] = [];
  let announced = 0;
  const prompt = createForgeWatchRequestPrompt(dialog as unknown as HTMLDialogElement, {
    blocked: () => blocked,
    describe: (value) => { dialog.shows = `${value.repository}#${value.number}`; },
    notice: (notice) => { notices.push(`${dialog.shows}:${notice ?? 'none'}`); },
    withdrawn: () => { announced += 1; },
  });
  return {dialog, prompt, notices, announced: () => announced};
}

function gateOn(now = () => 0, outcome: 'settled' | 'stale' = 'settled') {
  const on = promptOn();
  const decided: string[] = [];
  let elsewhere = 0;
  const gate = createForgeWatchRequestGate({
    choose: on.prompt.choose, withdraw: on.prompt.withdraw, now,
    decide: async (id, decision) => { decided.push(`${id}:${decision}`); return outcome; },
    answeredElsewhere: () => { elsewhere += 1; },
  });
  return {...on, gate, decided, elsewhere: () => elsewhere};
}

describe('forge watch request prompt', () => {
  test('Approve and Refuse settle the prompt with "yes" and "no"', async () => {
    const {dialog, prompt} = promptOn();
    const approve = prompt.choose(request(1));
    assert.deepEqual([dialog.open, dialog.shows], [true, 'example/project#1']);
    dialog.click('yes');
    assert.equal(await approve, 'yes');
    const refuse = prompt.choose(request(2));
    dialog.click('no');
    assert.equal(await refuse, 'no');
  });

  test('a value outside the forge answers, "always" included, reads as "Later"', async () => {
    const {dialog, prompt} = promptOn();
    const choice = prompt.choose(request(1));
    dialog.click('always');
    assert.equal(await choice, 'later');
  });

  test('Escape closes the prompt as "Later"', async () => {
    const {dialog, prompt} = promptOn();
    const choice = prompt.choose(request(1));
    dialog.escape();
    assert.equal(await choice, 'later');
  });

  test('a prompt is not opened over another modal', async () => {
    const {dialog, prompt} = promptOn(true);
    assert.equal(await prompt.choose(request(1)), null);
    assert.equal(dialog.open, false);
  });

  test('through the gate: Approve posts "yes", Refuse posts "no", Later posts nothing for 60 s', async () => {
    let clock = 0;
    const h = gateOn(() => clock);
    const run = h.gate.consider([request(1), request(2), request(3)]);
    h.dialog.click('yes');
    await settle();
    h.dialog.click('no');
    await settle();
    assert.equal(h.dialog.shows, 'example/project#3');
    h.dialog.click('later');
    await run;
    assert.deepEqual(h.decided, [`${ID(1)}:yes`, `${ID(2)}:no`]);
    clock = 30_000;
    await h.gate.consider([request(3)]);
    assert.equal(h.dialog.open, false, 'deferred for 60 s');
    clock = 60_000;
    const again = h.gate.consider([request(3)]);
    assert.deepEqual([h.dialog.open, h.dialog.shows], [true, 'example/project#3']);
    h.dialog.click('later');
    await again;
    assert.deepEqual(h.decided, [`${ID(1)}:yes`, `${ID(2)}:no`]);
  });

  test('through the gate: a request withdrawn while shown closes the dialog and is announced', async () => {
    const h = gateOn();
    const run = h.gate.consider([request(1), request(2)]);
    await h.gate.consider([request(2)]);
    await settle();
    assert.equal(h.announced(), 1);
    assert.deepEqual([h.dialog.open, h.dialog.shows], [true, 'example/project#2']);
    assert.deepEqual(h.notices, ['example/project#1:none', 'example/project#2:withdrawn']);
    h.dialog.click('later');
    await run;
    assert.deepEqual(h.decided, []);
  });

  test('through the gate: a 404 answer is reported as answered elsewhere', async () => {
    const h = gateOn(() => 0, 'stale');
    const run = h.gate.consider([request(1)]);
    h.dialog.click('no');
    await run;
    assert.equal(h.elsewhere(), 1);
  });
});
