// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Forge watch requests waiting for the owner (the listing's `forgeWatchRequests`): which entries
// the page accepts, which of them it may ask about (only those of a listed session), what the
// dialog says, and the shared approval gate with the answers "no" and "yes".
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {
  createForgeWatchRequestGate, describeForgeWatchRequest, listedForgeWatchRequests, validForgeWatchRequest,
  type ForgeWatchRequestChoice,
} from '../static/pane-actions.ts';

const ID = (n: number) => n.toString(16).padStart(32, '0');

const request = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: ID(n), state: 'pending',
  recipient: {id: 'review', created: 123.5, agent: 'codex'},
  request: `https://github.com/example/project/pull/${n}`,
  host: 'github.com', repository: 'example/project', number: n,
  created: 1797070000.5,
  ...overrides,
});

describe('forge watch request validation', () => {
  test('the contract entry is accepted, GitLab project paths included', () => {
    assert.equal(validForgeWatchRequest(request(42)), true);
    assert.equal(validForgeWatchRequest(request(42, {account: 'work_a-9'})), true);
    assert.equal(validForgeWatchRequest(request(42, {account: 'a'.repeat(32)})), true);
    assert.equal(validForgeWatchRequest(request(7, {host: 'gitlab.com', repository: 'group/sub/project',
      request: 'https://gitlab.com/group/sub/project/-/merge_requests/7'})), true);
  });

  test('an entry that departs from the contract is rejected', () => {
    const invalid: Record<string, unknown>[] = [
      {id: 'ABCDEF'.padEnd(32, '0')}, {id: ID(1).slice(1)}, {id: ID(1) + '0'}, {id: 42},
      {state: 'granted'}, {state: undefined},
      {recipient: null}, {recipient: []}, {recipient: {id: '', created: 1, agent: 'codex'}},
      {recipient: {id: 'review', created: '1', agent: 'codex'}},
      {recipient: {id: 'review', created: Number.NaN, agent: 'codex'}},
      {recipient: {id: 'review', created: 1}},
      {request: ''}, {request: 7}, {host: ''}, {repository: ''}, {repository: null},
      {number: 0}, {number: -3}, {number: 1.5}, {number: '42'}, {created: Infinity}, {created: null},
      ...['', 'a'.repeat(33), '-work', '9work', 'Work', 'default', 'a/b', 'a\n', '<b>', 'é', null, 42]
        .map(account => ({account})),
    ];
    for (const overrides of invalid) {
      assert.equal(validForgeWatchRequest(request(42, overrides)), false, JSON.stringify(overrides));
    }
    for (const value of [null, undefined, 'x', 42, [], [request(42)]]) {
      assert.equal(validForgeWatchRequest(value), false, JSON.stringify(value));
    }
  });
});

describe('forge watch requests of listed sessions', () => {
  const listing = [
    {kind: 'mesh', id: 't1', name: 'review', created: 123.5},
    {kind: 'mesh', id: 't2', name: 'other', created: 9},
  ];

  test('only a request whose recipient name and incarnation are listed is kept', () => {
    const kept = request(1);
    const otherIncarnation = request(2, {recipient: {id: 'review', created: 124, agent: 'codex'}});
    const unlisted = request(3, {recipient: {id: 'gone', created: 123.5, agent: 'codex'}});
    const byTabId = request(4, {recipient: {id: 't1', created: 123.5, agent: 'codex'}});
    assert.deepEqual(listedForgeWatchRequests([kept, otherIncarnation, unlisted, byTabId, {junk: true}], listing),
      [kept]);
  });

  test('a value that is not a list passes unchanged, so the gate keeps the list it had', () => {
    assert.equal(listedForgeWatchRequests(undefined, listing), undefined);
    assert.equal(listedForgeWatchRequests(null, listing), null);
  });
});

describe('forge watch request description', () => {
  test('it names the session, repository#number and host through the catalog', () => {
    const seen: unknown[] = [];
    const text = describeForgeWatchRequest(request(42) as never, (key, params) => {
      seen.push([key, params]);
      return 'described';
    });
    assert.equal(text, 'described');
    assert.deepEqual(seen, [['forgeWatch.requestDescription',
      {session: 'review', agent: 'codex', target: 'example/project#42', host: 'github.com'}]]);
  });

  test('it identifies standalone objects by their canonical URL', () => {
    const url = 'https://github.com/example/project/actions/runs/42';
    const workflow = request(42, {request: url});
    assert.ok(validForgeWatchRequest(workflow));
    describeForgeWatchRequest(workflow, (key, params) => {
      assert.equal(key, 'forgeWatch.ciRequestDescription');
      assert.equal(params?.target, url);
      return '';
    });
  });

  test('named pipeline approval describes CI status and result changes', () => {
    const url = 'https://gitlab.com/group/repo/-/pipelines/42';
    const pipeline = request(42, {request: url, host: 'gitlab.com', account: 'work'});
    describeForgeWatchRequest(pipeline, (key, params) => {
      assert.equal(key, 'forgeWatch.namedCiRequestDescription');
      assert.equal(params?.target, url);
      assert.equal(params?.account, 'work');
      return '';
    });
  });

  test('it passes the exact named account to the catalog', () => {
    const named = request(42, {account: 'work_a-9'});
    assert.ok(validForgeWatchRequest(named));
    describeForgeWatchRequest(named, (key, params) => {
      assert.equal(key, 'forgeWatch.namedRequestDescription');
      assert.equal(params?.account, 'work_a-9');
      return '';
    });
  });
});

/** The forge gate over a prompt the test settles by hand. */
function harness(decideOutcome: 'settled' | 'stale' | 'retry' = 'settled', now = () => 0) {
  const shown: string[] = [];
  const withdrawn: string[] = [];
  const decided: string[] = [];
  let elsewhere = 0;
  let settle: ((choice: ForgeWatchRequestChoice) => void) | null = null;
  const gate = createForgeWatchRequestGate({
    choose: (value, notice) => new Promise<ForgeWatchRequestChoice>((resolve) => {
      shown.push(notice === null ? value.id : `${value.id} (${notice})`);
      settle = resolve;
    }),
    decide: async (id, decision) => { decided.push(`${id}:${decision}`); return decideOutcome; },
    withdraw: (id) => { withdrawn.push(id); settle?.('withdrawn'); },
    answeredElsewhere: () => { elsewhere += 1; },
    now,
  });
  return {gate, shown, withdrawn, decided, elsewhere: () => elsewhere,
    answer: (choice: ForgeWatchRequestChoice) => settle?.(choice)};
}

describe('forge watch request gate', () => {
  test('approve and refuse post the decision', async () => {
    const h = harness();
    const run = h.gate.consider([request(1), request(2)]);
    h.answer('yes');
    await new Promise(resolve => setTimeout(resolve, 0));
    h.answer('no');
    await run;
    assert.deepEqual(h.decided, [`${ID(1)}:yes`, `${ID(2)}:no`]);
  });

  test('an entry that is not a valid pending request is never asked', async () => {
    const h = harness();
    await h.gate.consider([request(1, {state: 'granted'}), request(2, {id: 'not-hex'}), {id: ID(3)}]);
    assert.deepEqual(h.shown, []);
  });

  test('"later" posts nothing and defers the request for 60 seconds', async () => {
    let clock = 0;
    const h = harness('settled', () => clock);
    const run = h.gate.consider([request(1)]);
    h.answer('later');
    await run;
    assert.deepEqual(h.decided, []);
    clock = 59_999;
    await h.gate.consider([request(1)]);
    assert.deepEqual(h.shown, [ID(1)], 'not asked again before 60 s');
    clock = 60_000;
    const again = h.gate.consider([request(1)]);
    assert.deepEqual(h.shown, [ID(1), ID(1)]);
    h.answer('yes');
    await again;
    assert.deepEqual(h.decided, [`${ID(1)}:yes`]);
  });

  test('a 404 answer (stale) is reported as answered elsewhere and not retried', async () => {
    const h = harness('stale');
    const run = h.gate.consider([request(1), request(2)]);
    h.answer('yes');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(h.elsewhere(), 1);
    assert.deepEqual(h.shown, [ID(1), `${ID(2)} (answeredElsewhere)`]);
    h.answer('later');
    await run;
    await h.gate.consider([request(1)]);
    assert.deepEqual(h.shown, [ID(1), `${ID(2)} (answeredElsewhere)`], 'the stale request is not asked again');
  });

  test('an answer that could not be sent is asked again by a later list', async () => {
    const h = harness('retry');
    const run = h.gate.consider([request(1)]);
    h.answer('no');
    await run;
    assert.equal(h.elsewhere(), 0);
    const again = h.gate.consider([request(1)]);
    assert.deepEqual(h.shown, [ID(1), ID(1)]);
    h.answer('later');
    await again;
  });

  test('a request that leaves the list while shown is withdrawn, not decided', async () => {
    const h = harness();
    const run = h.gate.consider([request(1)]);
    await h.gate.consider([]);
    await run;
    assert.deepEqual(h.withdrawn, [ID(1)]);
    assert.deepEqual(h.decided, []);
  });
});
