// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The owner's consent to an agent's session request (create, restart, switch_account, settings).
// A page the owner cannot see must not claim the request, and a dialog that ends without an answer
// must never be recorded as a refusal: only an explicit "No" rejects. (Session-Mesh#615)
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {createConsentPrompt, createSessionRequestGate, sessionDecisionFailure, setTranslator} from '../static/pane-actions.ts';
import {FakeDialog, settle} from './helpers/fake-dialog.ts';

setTranslator((key) => key);

test('only a lost lease or legacy unnamed conflict triggers bounded reclaim', () => {
  assert.equal(sessionDecisionFailure(409, 'lease-lost'), 'lost');
  assert.equal(sessionDecisionFailure(409, undefined), 'lost');
  assert.equal(sessionDecisionFailure(409, 'decision-conflict'), 'stale');
  assert.equal(sessionDecisionFailure(409, 'decision-invalid'), 'stale');
  assert.equal(sessionDecisionFailure(404, 'request-missing'), 'stale');
  assert.equal(sessionDecisionFailure(404, undefined), 'retry');
  assert.equal(sessionDecisionFailure(409, 'stale-options'), 'retry');
  assert.equal(sessionDecisionFailure(409, 'other'), 'retry');
});

const pending = (id: string) => ({id, action: 'create', state: 'pending', preset: 'codex', model: null, source: {id: 'agent'}});

/** The real in-page dialog behind the gate, over one fake dialog. */
type RequestGatePolicy = Pick<Parameters<typeof createSessionRequestGate>[0], 'shouldPrompt'>;

function world(options: RequestGatePolicy & {canAsk?: () => boolean; now?: () => number} = {}) {
  const dialog = new FakeDialog();
  const prompt = createConsentPrompt<{id: string; description: string}, "no" | "yes">(["no", "yes"],
    dialog as unknown as HTMLDialogElement,
    {blocked: () => false, describe: ask => { dialog.shows = ask.id; }});
  const claims: string[] = [];
  const decided: string[] = [];
  const notices: string[] = [];
  const gate = createSessionRequestGate({
    ...options,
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
  test('the shared session request dialog has one title per catalog', () => {
    for (const locale of ['en', 'fr']) {
      const raw = readFileSync(new URL('../static/i18n/' + locale + '.json', import.meta.url), 'utf8');
      assert.equal(raw.match(/"paneActions\.sessionRequest\.title"\s*:/g)?.length, 1, locale);
    }
  });

  test('Escape defers the first request and a changed launch title invalidates the second answer', async () => {
    let now = 0;
    const {dialog, gate, claims, decided, notices} = world({now: () => now});
    const a = pending('a');
    const b = {...pending('b'), title: 'original', options_revision: 'same'};
    const first = gate.consider([a, b]);
    await settle();
    assert.equal(dialog.shows, 'a');
    dialog.escape();
    await settle();
    assert.deepEqual([dialog.open, dialog.shows], [true, 'b']);
    await gate.consider([a, {...b, title: 'revised'}]);
    dialog.click('yes');
    await first;
    assert.deepEqual([claims, decided], [[], []]);
    assert.deepEqual(notices, ['paneActions.sessionRequest.changed']);
    now = 1001;
    await gate.consider([a]);
    assert.deepEqual([dialog.open, gate.pendingIds()], [false, ['a']]);
    const retry = gate.resume('a');
    await settle();
    assert.deepEqual([dialog.open, dialog.shows], [true, 'a']);
    dialog.click('no');
    await retry;
    assert.deepEqual(decided, ['a:reject']);
  });

  test('a create request names its session-list folder in the dialog and the approval (#899)', async () => {
    const dialog = new FakeDialog();
    const asked: {fields?: readonly (readonly [string, string])[]}[] = [];
    const prompt = createConsentPrompt<{id: string; description: string; fields?: readonly (readonly [string, string])[]}, "no" | "yes">(
      ["no", "yes"], dialog as unknown as HTMLDialogElement,
      {blocked: () => false, describe: ask => { dialog.shows = ask.id; asked.push(ask); }});
    const decisions: unknown[][] = [];
    const gate = createSessionRequestGate({
      canAsk: () => true, choose: prompt.choose, withdraw: prompt.withdraw,
      claim: async () => ({kind: 'claimed', claimNonce: 'n'.repeat(32)}),
      decide: async (...args) => { decisions.push(args); return 'settled'; },
      notify: () => {}, now: () => 0, deferMs: 1000,
    });
    const placed = gate.consider([{...pending('p'), folder: 'Planning', options_revision: 'r'}]);
    await settle();
    assert.deepEqual(asked[0]?.fields, [['paneActions.sessionRequest.listFolder', 'Planning']]);
    dialog.click('yes');
    await placed;
    assert.deepEqual(decisions, [['p', true, 'n'.repeat(32), 'r', true, undefined, 'Planning', false]]);
    // Without a folder the approval carries none, as before.
    const plain = gate.consider([{...pending('q'), options_revision: 'r'}]);
    await settle();
    dialog.click('yes');
    await plain;
    assert.deepEqual(decisions[1], ['q', true, 'n'.repeat(32), 'r', false, undefined, undefined, false]);
  });

  test('an answer to an outdated open dialog does not claim the revised request', async () => {
    const {dialog, gate, claims, decided, notices} = world();
    const first = gate.consider([{...pending('a'), options_revision: 'old'}]);
    await gate.consider([{...pending('a'), options_revision: 'new'}]);
    dialog.click('yes');
    await first;
    assert.deepEqual([claims, decided], [[], []]);
    assert.deepEqual(notices, ['paneActions.sessionRequest.changed']);
    const updated = gate.reconsider();
    await settle();
    assert.equal(dialog.open, true);
    dialog.click('no');
    await updated;
    assert.deepEqual(decided, ['a:reject']);
  });
  test('withdrawal of the first dialog cannot orphan its replacement', async () => {
    const {dialog, gate, claims} = world();
    const first = gate.consider([pending('a'), pending('b')]);
    const second = gate.consider([pending('b')]);
    await settle();
    assert.deepEqual([dialog.open, dialog.shows], [true, 'b']);
    await gate.consider([]);
    await settle();
    assert.equal(dialog.open, false);
    await Promise.all([first, second]);
    assert.deepEqual(claims, []);
  });

  test('a removed request is not shown when the earlier dialog finishes', async () => {
    const {dialog, gate, claims} = world();
    const first = gate.consider([pending('a'), pending('b')]);
    await gate.consider([pending('a')]);
    dialog.escape();
    await settle();
    assert.equal(dialog.open, false);
    await first;
    assert.deepEqual(claims, []);
  });

  test('a waiting request uses the latest description and revision', async () => {
    const revisions: (string | undefined)[] = [];
    const descriptions: string[] = [];
    let visible = true;
    const gate = createSessionRequestGate({
      canAsk: () => visible,
      choose: async ask => { descriptions.push(ask.description); return 'yes'; },
      claim: async () => ({kind: 'claimed', claimNonce: 'n'.repeat(32)}),
      decide: async (_id, _approve, _nonce, revision) => { revisions.push(revision); return 'settled'; },
      notify: () => {},
    });
    const first = gate.consider([pending('a'), {...pending('b'), options_revision: 'old'}]);
    visible = false;
    const next = gate.consider([pending('a'), {...pending('b'), model: 'updated-model', options_revision: 'new'}]);
    visible = true;
    await Promise.all([first, next]);
    assert.deepEqual(revisions, [undefined, 'new']);
    assert.equal(descriptions[1], 'paneActions.sessionRequest.createWithModel');
  });

  test('a page the owner cannot see does not claim, and claims once it can', async () => {
    let visible = false;
    const {dialog, gate, claims, decided} = world({canAsk: () => visible});
    await gate.consider([pending('r1')]);
    assert.deepEqual([claims, decided, dialog.open], [[], [], false]);
    visible = true;
    const asked = gate.reconsider();
    await settle();
    assert.deepEqual([claims, dialog.open], [[], true], 'the dialog opens without a claim');
    dialog.click('yes');
    await asked;
    assert.deepEqual([claims, decided], [['r1'], ['r1:approve']], 'the claim follows the answer');
  });

  test('out-of-workspace requests stay in the global queue and do not block an eligible prompt', async () => {
    const {dialog, gate, claims, decided} = world({
      shouldPrompt: source => source.id === 'agent' && source.created === 1,
    });
    const outside = {...pending('outside'), source: {id: 'agent', created: 2}};
    const eligible = {...pending('eligible'), source: {id: 'agent', created: 1}};
    const first = gate.consider([outside, outside, eligible]);
    await settle();
    assert.deepEqual(gate.pendingIds(), ['outside', 'eligible']);
    assert.deepEqual([dialog.open, dialog.shows, claims], [true, 'eligible', []]);
    dialog.click('no');
    await first;
    await gate.reconsider();
    assert.deepEqual([dialog.open, decided, gate.pendingIds()], [false, ['eligible:reject'], ['outside']]);
    const resumed = gate.resume('outside');
    await settle();
    assert.deepEqual([dialog.open, dialog.shows], [true, 'outside']);
    dialog.click('yes');
    await resumed;
    assert.deepEqual([decided, gate.pendingIds()], [['eligible:reject', 'outside:approve'], []]);
  });

  test('Escape leaves the request globally pending until the owner resumes it', async () => {
    let clock = 0;
    const {dialog, gate, claims, decided} = world({now: () => clock});
    const first = gate.consider([pending('r1'), pending('r1')]);
    await settle();
    assert.deepEqual(gate.pendingIds(), ['r1'], 'one request identity yields one pending item');
    dialog.escape();
    await first;
    assert.deepEqual(decided, [], 'closing without an answer is not a refusal');
    await gate.consider([pending('r1')]);
    clock = 120_000;
    await gate.consider([pending('r1')]);
    assert.deepEqual([claims.length, dialog.open], [0, false], 'a poll never opens a dismissed request again');
    const second = gate.resume('r1');
    await settle();
    assert.deepEqual([claims.length, dialog.open], [0, true]);
    dialog.click('yes');
    await second;
    assert.deepEqual(decided, ['r1:approve']);
    assert.deepEqual(gate.pendingIds(), []);
  });

  test('a pending item that disappears before resumption does not open or claim a request', async () => {
    const {dialog, gate, claims} = world();
    const first = gate.consider([pending('gone')]);
    await settle();
    dialog.escape();
    await first;
    await gate.consider([]);
    await gate.resume('gone');
    assert.deepEqual([dialog.open, claims, gate.pendingIds()], [false, [], []]);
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
    assert.deepEqual([dialog.open, claims.length], [true, 0]);
    dialog.click('no');
    await done;
    assert.deepEqual(decided, ['r1:reject']);
  });
});

// A server that holds a claim for 45 s, does not renew it, and refuses a decision after it lapses
// (ocaml/front_lifecycle/session_request_db.ml).
const LEASE = 45_000;
function leasing(policy: RequestGatePolicy = {}) {
  const clock = {now: 0};
  type Row = {state: 'pending' | 'claimed' | 'decided'; nonce: string | null; expires: number; applied: string | null};
  const rows = new Map<string, Row>();
  const log: string[] = [];
  const notices: string[] = [];
  const asked: string[] = [];
  let answers: string[] = [];
  let failDecide = 0;
  let loseDecide = 0;
  let serial = 0;
  const expire = (row: Row) => { if (row.state === 'claimed' && row.expires <= clock.now) { row.state = 'pending'; row.nonce = null; } };
  const gate = createSessionRequestGate({
    ...policy,
    canAsk: () => true,
    now: () => clock.now,
    jitterMs: () => 0,
    choose: async ask => { asked.push(ask.id); return (answers.shift() ?? 'later') as 'yes' | 'no' | 'later'; },
    claim: async (id, nonce) => {
      const row = rows.get(id);
      if (row === undefined || row.state === 'decided') return 'stale';
      expire(row);
      log.push(`claim:${id}:${nonce ?? '-'}`);
      if (row.state === 'claimed') return nonce === row.nonce ? {kind: 'claimed', claimNonce: nonce} : {kind: 'busy', leaseExpiresAt: row.expires / 1000};
      if (nonce !== undefined) return 'expired';
      row.state = 'claimed'; row.nonce = `claim-${serial += 1}`; row.expires = clock.now + LEASE;
      return {kind: 'claimed', claimNonce: row.nonce};
    },
    decide: async (id, approve, nonce) => {
      const row = rows.get(id)!;
      expire(row);
      if (failDecide > 0) { failDecide -= 1; return 'retry'; }
      if (loseDecide > 0) { loseDecide -= 1; row.state = 'pending'; row.nonce = null; return 'lost'; }
      if (row.state !== 'claimed' || row.nonce !== nonce) return 'lost';
      row.state = 'decided'; row.applied = approve ? 'approve' : 'reject';
      return 'settled';
    },
    notify: message => { notices.push(message); },
  });
  return {
    clock, rows, log, notices, asked, gate,
    answer: (...values: string[]) => { answers = values; },
    failDecide: (n: number) => { failDecide = n; },
    loseDecide: (n: number) => { loseDecide = n; },
    add: (shape: Record<string, unknown>) => {
      rows.set(shape.id as string, {state: 'pending', nonce: null, expires: 0, applied: null, shape} as Row & {shape: unknown});
    },
    list: () => [...rows.values()].filter(row => row.state !== 'decided').map(row => (row as unknown as {shape: unknown}).shape),
  };
}

const SHAPES: Record<string, Record<string, unknown>> = {
  create: {id: 'a', action: 'create', state: 'pending', preset: 'codex', model: null, source: {id: 'agent'}, options_revision: 'rev1'},
  restart: {id: 'a', action: 'restart', state: 'pending', preset: 'codex', model: null, source: {id: 'agent'}},
  settings: {id: 'a', action: 'settings', state: 'pending', preset: 'codex', model: 'm', effort: 'high', source: {id: 'agent'}},
  switch_account: {id: 'a', action: 'switch_account', state: 'pending', preset: 'codex', model: null, source: {id: 'agent'},
    account: 'work', from_account: 'default'},
};

describe('a claim lease that lapses under the owner (Session-Mesh#615)', () => {
  test('an answer can be retried after its session leaves the current workspace', async () => {
    let active = true;
    const world = leasing({shouldPrompt: () => active});
    world.add(SHAPES.create!);
    world.answer('yes');
    world.failDecide(1);
    await world.gate.consider(world.list());
    active = false;
    await world.gate.reconsider();
    assert.deepEqual(world.asked, ['a']);
    assert.equal(world.rows.get('a')!.applied, 'approve');
  });
  for (const [action, shape] of Object.entries(SHAPES)) {
    test(`${action}: an answer given long after the lease length is applied, never "decided elsewhere"`, async () => {
      const world = leasing();
      world.add(shape);
      world.answer('yes');
      await world.gate.consider(world.list());
      assert.deepEqual(world.log.slice(0, 1), ['claim:a:-'], 'the claim follows the answer');
      assert.equal(world.rows.get('a')!.applied, 'approve');
      assert.deepEqual(world.notices, []);
    });

    test(`${action}: the dialog open for longer than the lease claims nothing meanwhile`, async () => {
      const world = leasing();
      world.add(shape);
      let release: (value: 'yes') => void = () => {};
      const gate = createSessionRequestGate({
        canAsk: () => true, now: () => world.clock.now,
        choose: () => new Promise(resolve => { release = resolve as typeof release; }),
        claim: async id => { world.log.push(`claim:${id}`); return {kind: 'claimed', claimNonce: 'n'.repeat(32)}; },
        decide: async (id, approve) => { world.rows.get(id)!.applied = approve ? 'approve' : 'reject'; return 'settled'; },
        notify: message => world.notices.push(message),
      });
      const done = gate.consider(world.list());
      await settle();
      world.clock.now += 10 * LEASE;
      assert.deepEqual(world.log, [], 'nothing is claimed while the owner reads');
      release('yes');
      await done;
      assert.deepEqual([world.rows.get('a')!.applied, world.notices], ['approve', []]);
    });

    test(`${action}: a failed decision and a lapsed lease still apply the answer, with one dialog`, async () => {
      const world = leasing();
      world.add(shape);
      world.answer('no');
      world.failDecide(1);
      await world.gate.consider(world.list());
      assert.equal(world.rows.get('a')!.applied, null, 'the network failure left the request open');
      world.clock.now += 2 * LEASE;
      await world.gate.consider(world.list());      // the old nonce is refused: expired
      await world.gate.consider(world.list());      // a fresh claim
      assert.equal(world.rows.get('a')!.applied, 'reject');
      assert.deepEqual(world.asked, ['a'], 'the owner is not asked twice');
      assert.deepEqual(world.notices, []);
    });
  }

  test('a decision refused as lost is retried under a fresh claim', async () => {
    const world = leasing();
    world.add(SHAPES.create!);
    world.answer('yes');
    world.loseDecide(1);
    await world.gate.consider(world.list());
    await world.gate.consider(world.list());
    assert.equal(world.rows.get('a')!.applied, 'approve');
    assert.deepEqual([world.asked, world.notices], [['a'], []]);
  });

  test('repeated lease loss keeps the request in the queue and resumption asks for a fresh answer', async () => {
    const world = leasing();
    world.add(SHAPES.create!);
    world.answer('yes');
    world.loseDecide(10);
    for (let round = 0; round < 5; round += 1) await world.gate.consider(world.list());
    assert.deepEqual([world.rows.get('a')!.state, world.rows.get('a')!.applied], ['pending', null]);
    assert.deepEqual(world.notices, ['paneActions.sessionRequest.answerLost']);
    assert.deepEqual(world.gate.pendingIds(), ['a']);
    assert.deepEqual(world.asked, ['a']);
    assert.equal(world.log.length, 3, 'automatic retries stop when the answer is lost');
    world.loseDecide(0);
    world.answer('no');
    await world.gate.resume('a');
    assert.deepEqual(world.asked, ['a', 'a']);
    assert.equal(world.rows.get('a')!.applied, 'reject', 'the original approval is discarded');
    assert.deepEqual(world.gate.pendingIds(), []);
  });

  test('a request that vanished before the answer was recorded says so, not "decided elsewhere"', async () => {
    const world = leasing();
    world.add(SHAPES.create!);
    world.answer('yes');
    world.failDecide(1);
    await world.gate.consider(world.list());
    world.rows.get('a')!.state = 'decided';
    await world.gate.consider([]);
    assert.deepEqual(world.notices, ['paneActions.sessionRequest.stale']);
  });

  test('an explicitly resumed dialog still needs a fresh answer', async () => {
    const world = leasing();
    world.add(SHAPES.create!);
    world.answer('later', 'yes');
    await world.gate.consider(world.list());
    assert.deepEqual([world.log, world.rows.get('a')!.applied], [[], null]);
    world.clock.now += 60_000;
    await world.gate.consider(world.list());
    assert.deepEqual(world.asked, ['a']);
    await world.gate.resume('a');
    assert.deepEqual(world.asked, ['a', 'a']);
    assert.equal(world.rows.get('a')!.applied, 'approve');
  });
});
