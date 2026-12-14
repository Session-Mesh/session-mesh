// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The status sections at the top of the sidebar: "Waiting for you", "Finished, unread" and "Active"
// (copies of the sessions in that state), collapsible, hidden when empty. Replaces
// tests/browser/test_sidebar_sections.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {Batch0Mesh, skip, ui} from './browser-fixtures/batch0-harness.ts';
import {Boards, FirstReplyGate, type BoardPage, type Spec} from './browser-fixtures/batch0-sidebar.ts';

declare const data: {mesh: unknown[]; external: unknown[]; management: any};
declare const active: {id?: string} | null;
declare const activityRanking: unknown;
declare let pinQueue: Promise<void>;
declare function addPin(agent: string, sid: string, label: string, guessed: boolean, scope: string): Promise<void> | void;
declare function renderList(force?: boolean): void;
declare function pinFeedback(): void;
declare function refresh(): Promise<void>;
declare function pinnedSessions(): {id: string; label: string}[];
declare function listItem(id: string): Element;
declare const MeshSessionActivity: {update(previous: unknown, mesh: unknown[], management: unknown, now: number): unknown};
declare const $: (selector: string) => Element;

const PHONE = {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true};
const SID = '01a162e0-89bf-75d2-93db-abc74e04973f';
// the fixture sessions: two waiting (oldest wait first), two unread (newest first), two working
const SPECS: Spec[] = [
  ['w-new', 'waiting', 0, 30], ['w-old', 'waiting', 0, 600],
  ['u-old', 'idle', 20, null], ['u-new', 'idle', 90, null],
  ['b-old', 'busy', -50, null], ['b-new', 'busy', -5, null],
];

describe('sidebar sections', {skip}, () => {
  let mesh: Batch0Mesh;
  let boards: Boards;
  before(async () => { mesh = new Batch0Mesh(); await mesh.start(); });
  after(async () => { await mesh?.stop(); });
  beforeEach(() => { boards = new Boards(mesh); });
  afterEach(async () => { await boards.close(); });

  const headings = (tab: Page) => tab.$$eval('#list .status-head > span:nth-child(2)', els => els.map(e => e.textContent));
  const ids = (tab: Page, st: string) => tab.$$eval(`#list .${st}-section .item`, els => els.map(e => (e as HTMLElement).dataset.id));
  const allTitles = () => [ui('list.status.wait.title'), ui('list.status.unread.title'), ui('list.status.busy.title')];

  test('pi can be selected in new session dialog', async () => {
    const tab = await boards.open([]);
    const errors: string[] = [];
    tab.on('pageerror', error => errors.push(String(error)));
    await tab.locator('#btn-new').click();
    await tab.waitForTimeout(100);
    assert.deepEqual(errors, []);
    const pi = tab.locator('input[name="preset"][value="pi"]');
    await tab.locator('label:has(input[name="preset"][value="pi"])').click();
    assert.equal(await pi.isChecked(), true);
  });

  test('each state has its titled section in order', async () => {
    const tab = await boards.open(SPECS);
    assert.deepEqual(await headings(tab), allTitles());
    assert.deepEqual(await ids(tab, 'wait'), ['w-old', 'w-new']);      // oldest wait first
    assert.deepEqual(await ids(tab, 'unread'), ['u-new', 'u-old']);    // newest first
    assert.deepEqual(await ids(tab, 'busy'), ['b-new', 'b-old']);      // most recently active first
    const counts = await tab.$$eval('#list .status-head .count', els => els.map(e => e.textContent!.trim()));
    assert.deepEqual(counts, ['2', '2', '2']);
    assert.ok((await tab.innerText('#list .wait-section .item[data-id="w-old"] .meta')).includes(ui('session.state.wait')));
  });

  test('each heading explains itself', async () => {
    const tab = await boards.open(SPECS);
    for (const st of ['wait', 'unread', 'busy']) {
      const head = `#list .status-head.${st}`;
      const text = await tab.getAttribute(head, 'title');
      assert.ok(text!.length > 40);
      assert.equal(await tab.getAttribute(`${head} .help`, 'title'), text);
    }
    assert.equal(await tab.getAttribute('#list .status-head.wait', 'title'), ui('list.status.wait.help'));
    assert.equal(await tab.getAttribute('#list .status-head.unread', 'title'), ui('list.status.unread.help'));
    assert.equal(await tab.getAttribute('#list .status-head.busy', 'title'), ui('list.status.busy.help'));
  });

  for (const agent of ['codex', 'pi']) {
    test(`pinned closed conversation survives reload and opens without resuming (${agent})`, async () => {
      const tab = await boards.open([]);
      const calls: string[] = [];
      const detail = {agent, id: SID, cwd: '/tmp', name: 'cleanup', updated: 0, started: 0, n_user: 0, n_assistant: 0,
        bytes: 0, tin: 0, tout: 0, tcr: 0, tcw: 0};
      await tab.route(`**/api/history/${agent}/${SID}`, route => { calls.push('detail'); return route.fulfill({json: detail}); });
      await tab.route('**/api/history/resume', route => { calls.push('resume'); return route.fulfill({json: {id: 'new'}}); });
      await tab.evaluate(([sid, kind]) => addPin(kind!, sid!, 'Nettoyage disque', false, 'device'), [SID, agent]);
      assert.equal(await tab.locator('.pinned-sessions .name').innerText(), 'Nettoyage disque');
      await tab.reload();
      await tab.waitForFunction(() => active !== null, undefined, {timeout: 3000});
      await tab.locator('.pinned-sessions .item').click();
      await tab.getByRole('button', {name: ui('history.card.resumeHere')}).waitFor();
      assert.deepEqual(calls, ['detail']);
      await tab.getByRole('button', {name: ui('pin.unpin'), exact: true}).click();
      await tab.waitForFunction(() => pinnedSessions().length === 0);
      assert.equal(await tab.locator('.pinned-sessions').count(), 0);
      await tab.getByRole('button', {name: ui('pin.pinDevice')}).click();
      assert.equal(await tab.locator('.pinned-sessions .name').innerText(), 'cleanup');
      assert.deepEqual(calls, ['detail']);
    });
  }

  test('a pending Resume remains disabled when pin feedback redraws the History card', async () => {
    const tab = await boards.open([]);
    const detail = {agent: 'pi', id: SID, cwd: '/tmp', name: 'resume', updated: 0, started: 0};
    await tab.route(`**/api/history/pi/${SID}`, route => route.fulfill({json: detail}));
    const release = Promise.withResolvers<void>();
    let requests = 0;
    await tab.route('**/api/history/resume', async route => {
      requests++;
      await release.promise;
      await route.fulfill({json: {id: 'resumed'}});
    });
    await tab.evaluate(sid => addPin('pi', sid, 'resume', false, 'device'), SID);
    await tab.locator('.pinned-sessions .item').click();
    const resume = tab.locator('[data-hact="resume"]');
    try {
      await Promise.all([tab.waitForRequest('**/api/history/resume'), resume.click()]);
      await tab.evaluate(() => pinFeedback());
      assert.equal(await resume.isDisabled(), true);
      await resume.evaluate(button => (button as HTMLButtonElement).click());
      assert.equal(requests, 1);
    } finally { release.resolve(); }
  });

  async function boardWithPinnableSession(agent: string): Promise<BoardPage> {
    const tab = await boards.open([]);
    tab.sessions.mesh = [{id: 'mesh-clean', kind: 'mesh', name: 'Disque', cwd: '/tmp', cmd: agent, created: 1,
      agent: {type: agent, session_id: SID, status: 'idle'}}];
    await tab.evaluate(() => refresh());
    await tab.locator('#list .loose .item[data-id="mesh-clean"]').waitFor();
    return tab;
  }

  for (const agent of ['codex', 'pi']) {
    test(`pin active mesh conversation from context menu (${agent})`, async () => {
      const tab = await boardWithPinnableSession(agent);
      await tab.locator('#list .item[data-id="mesh-clean"]').click({button: 'right'});
      await tab.getByRole('menuitem', {name: ui('pin.pinDevice')}).click();
      assert.equal(await tab.locator('.pinned-sessions .name').innerText(), 'Disque');
      assert.equal(await tab.locator('.pinned-sessions .item').getAttribute('data-id'), 'mesh-clean');
      await tab.evaluate(() => { (data.mesh[0] as {label?: string}).label = 'Nouveau nom'; renderList(true); });
      assert.equal(await tab.locator('.pinned-sessions .name').innerText(), 'Nouveau nom');
      assert.equal(await tab.evaluate(() => pinnedSessions()[0]!.id), SID);
      await tab.getByRole('button', {name: ui('pins.unpinLabel', {label: 'Nouveau nom'})}).click();
      await tab.locator('.pinned-sessions').waitFor({state: 'detached', timeout: 3000});
      assert.equal(await tab.evaluate(() => pinnedSessions().length), 0);
    });
  }

  test('missing transcript can still be unpinned', async () => {
    const tab = await boards.open([]);
    await tab.evaluate(sid => addPin('codex', sid, 'Ancienne session', false, 'device'), SID);
    await tab.route(`**/api/history/codex/${SID}`, route => route.fulfill({status: 404, body: 'Session not found'}));
    await tab.locator('.pinned-sessions .item').click();
    await tab.getByText(ui('server.sessionNotFound')).waitFor();
    await tab.getByRole('button', {name: ui('pins.unpinLabel', {label: 'Ancienne session'})}).click();
    await tab.locator('.pinned-sessions').waitFor({state: 'detached', timeout: 3000});
    assert.equal(await tab.evaluate(() => pinnedSessions().length === 0), true);
  });

  test('renaming updates saved pin without changing its identity', async () => {
    const tab = await boardWithPinnableSession('codex');
    await tab.evaluate(sid => addPin('codex', sid, 'Disque', false, 'device'), SID);
    await tab.route('**/api/organize', route => route.fulfill({json: {sessions: {'mesh-clean': {label: 'Nettoyage'}}}}));
    await tab.locator('#list .loose .item[data-id="mesh-clean"] .name').dblclick();
    await tab.locator('#list input.rename').fill('Nettoyage');
    await tab.locator('#list input.rename').press('Enter');
    await tab.waitForFunction(() => pinnedSessions()[0]?.label === 'Nettoyage');
    assert.equal(await tab.evaluate(() => pinnedSessions()[0]!.id), SID);
  });

  test('board teardown finishes an in-flight reply', async () => {
    // A route handler still running when the cleanup starts must finish before its context closes.
    const tab = await boards.open([]);
    const gate = new FirstReplyGate();
    tab.sessions.gate = gate;
    let cleanupStarted = false;
    let finishedAtClose: boolean | undefined;
    const unroute = tab.unrouteAll.bind(tab);
    const close = tab.context().close.bind(tab.context());
    tab.unrouteAll = async options => {
      assert.deepEqual(options, {behavior: 'wait'});
      cleanupStarted = true;
      await unroute(options);
    };
    tab.context().close = async options => { cleanupStarted = true; finishedAtClose = gate.replyFinished.done; await close(options); };
    void tab.evaluate(() => { void refresh(); });
    let cleanup: Promise<void> | undefined;
    try {
      await Promise.race([gate.replyStarted.promise, new Promise((_, no) => setTimeout(() => no(new Error('reply never started')), 5000))]);
      // The fixture's release step only frees its own gate; this test's gate stays closed, as in a stuck reply.
      cleanup = boards.close();
      for (let i = 0; i < 50 && !cleanupStarted; i++) await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(cleanupStarted, 'cleanup never started');
      assert.equal(gate.replyFinished.done, false);
    } finally {
      gate.replyRelease.set();
      await cleanup;
    }
    assert.equal(gate.replyFinished.done, true);
    assert.equal(finishedAtClose, true, 'context closed before its route finished');
  });

  test('pins are escaped and fit on mobile', async () => {
    const tab = await boards.open([], PHONE);
    const label = '<img src=x onerror=alert(1)>' + ' trèslong'.repeat(20);
    await tab.evaluate(([sid, text]) => addPin('codex', sid!, text!, false, 'device'), [SID, label]);
    await tab.locator('#btn-menu').click();
    assert.equal(await tab.locator('.pinned-sessions img').count(), 0);
    assert.equal(await tab.locator('.pinned-sessions .name').innerText(), label);
    assert.equal(await tab.locator('.pin-row').evaluate(row => row.scrollWidth <= row.clientWidth), true);
    await tab.locator('[data-unpin-id]').tap();
    await tab.locator('.pinned-sessions').waitFor({state: 'detached', timeout: 3000});
  });

  test('storage failure is reported without adding pin', async () => {
    const tab = await boards.open([]);
    await tab.evaluate(() => {
      Storage.prototype.setItem = function () { throw new Error('quota'); };
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      pinQueue = pinQueue.then(() => gate);
      (window as any).__releasePinQueue = release;
    });
    let settled = false;
    const attempt = tab.evaluate(() => {
      (window as any).__pinAttemptStarted = true;
      return addPin('codex', '01a162e0-89bf-75d2-93db-abc74e04973f', 'Disque', false, 'device');
    }).then(() => { settled = true; });
    await tab.waitForFunction(() => (window as any).__pinAttemptStarted === true);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false, 'evaluate must remain pending while the pin attempt is queued');
    await tab.evaluate(() => (window as any).__releasePinQueue());
    await attempt;
    assert.equal(await tab.locator('#flash').innerText(), ui('pins.storageUnavailable'));
    assert.equal(await tab.locator('.pinned-sessions').count(), 0);
  });

  test('a known non-resumable agent has its own launch badge', async () => {
    // `external.length >= 0` is true before refresh runs. Hold that refresh and prove the fixture
    // still waits for its response before the test injects Pi.
    const gate = new FirstReplyGate();
    const opening = boards.open([], {gate});
    const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise, new Promise<never>((_, no) => setTimeout(() => no(new Error('timeout')), ms))]);
    await within(gate.replyStarted.promise, 5000);
    await within(gate.readyStarted.promise, 5000);
    gate.readyRelease.set();
    let stillOpening = false;
    try { await within(opening, 1000); } catch { stillOpening = true; }
    gate.replyRelease.set();
    await within(gate.replyFinished.promise, 5000);
    const tab = await within(opening, 5000);
    assert.equal(stillOpening, true);
    await tab.evaluate(() => {
      data.mesh = [{id: 'pi', name: 'pi', kind: 'mesh', cwd: '/tmp/pi', cmd: 'pi', known_agent: 'pi', agent: null,
        created: 1, activity: 1, attached: 0, rank: null}];
      renderList();
    });
    const badge = '#list .item[data-id="pi"] .tag.known-agent';
    assert.equal(await tab.innerText(badge), 'pi');
    assert.equal(await tab.getAttribute(badge, 'title'), ui('list.knownAgentTitle'));
  });

  test('the question mark shows the text on a phone without folding', async () => {
    const tab = await boards.open(SPECS, PHONE);
    await tab.click('#btn-menu');
    await tab.waitForTimeout(600);
    const expected = await tab.getAttribute('#list .status-head.busy', 'title');
    await tab.tap('#list .status-head.busy .help');
    await tab.waitForFunction(text => document.body.innerText.includes(text!), expected);
    assert.deepEqual(await ids(tab, 'busy'), ['b-new', 'b-old']);   // still open
  });

  test('an empty section is not shown', async () => {
    const tab = await boards.open([['b1', 'busy', -5, null], ['w1', 'waiting', 0, 10]]);
    assert.deepEqual(await headings(tab), [ui('list.status.wait.title'), ui('list.status.busy.title')]);
    tab.sessions.specs = [['b1', 'busy', -5, null]];
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(() => document.querySelectorAll('#list .status-head').length === 1);
    assert.deepEqual(await headings(tab), [ui('list.status.busy.title')]);
  });

  test('collapsing a section persists across a reload', async () => {
    const tab = await boards.open(SPECS);
    await tab.click('#list .status-head.busy');
    assert.deepEqual(await ids(tab, 'busy'), []);
    assert.equal(await tab.isVisible('#list .status-head.busy'), true);   // the heading stays, with its count
    assert.deepEqual(await ids(tab, 'wait'), ['w-old', 'w-new']);          // the others are untouched
    await tab.reload();
    await tab.waitForSelector('#list .status-head.busy');
    assert.deepEqual(await ids(tab, 'busy'), []);
    assert.ok((await tab.evaluate(() => JSON.parse(localStorage.getItem('mesh.folded')!) as string[])).includes('st:busy'));
    await tab.click('#list .status-head.busy');
    assert.deepEqual(await ids(tab, 'busy'), ['b-new', 'b-old']);
  });

  test('clicking a copy opens that session', async () => {
    const tab = await boards.open(SPECS);
    await tab.click('#list .busy-section .item[data-id="b-old"]');
    await tab.waitForFunction(() => active?.id === 'b-old');
    // the row in the outside group (not the copy) is the one the menu and focus code use
    assert.equal(await tab.evaluate(() => listItem('b-old').closest('.todo')), null);
  });

  test('a copy has the context menu and cannot be dragged', async () => {
    const tab = await boards.open([['b-one', 'busy', -5, null]]);
    const row = '#list .busy-section .item[data-id="b-one"]';
    assert.equal(await tab.getAttribute(row, 'draggable'), null);
    await tab.locator(row).scrollIntoViewIfNeeded();
    await tab.waitForTimeout(300);
    await tab.click(row, {button: 'right'});
    await tab.waitForSelector('.ctx-menu [role=menuitem]');
    const labels = await tab.$$eval('.ctx-menu [role=menuitem]', els => els.map(e => e.textContent!.trim()));
    assert.deepEqual(labels, [ui('common.open'), ui('menu.openInColumn')]);
  });

  test('the footer counts each state', async () => {
    const tab = await boards.open(SPECS);
    assert.equal(await tab.innerText('#foot'), [ui('list.foot.sessions', {n: 6}), ui('list.foot.active', {n: 2}),
      ui('list.foot.waiting', {n: 2}), ui('list.foot.unread', {n: 2})].join(' · '));
    tab.sessions.specs = [['b1', 'busy', -5, null]];
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(text => $('#foot').textContent === text,
      [ui('list.foot.sessions', {n: 1}), ui('list.foot.active', {n: 1})].join(' · '));
  });

  test('the filter applies to the sections', async () => {
    const tab = await boards.open(SPECS);
    await tab.fill('#filter', 'b-new');
    assert.deepEqual(await headings(tab), [ui('list.status.busy.title')]);
    assert.deepEqual(await ids(tab, 'busy'), ['b-new']);
    await tab.fill('#filter', '');
    assert.deepEqual(await headings(tab), allTitles());
  });

  test('a background shell is its own quiet state outside the sections', async () => {
    // claude's "shell": the turn is over, a background shell it left still runs
    const tab = await boards.open([['s-seen', 'shell', -50, null], ['s-new', 'shell', 90, null]]);
    assert.deepEqual(await ids(tab, 'unread'), ['s-new']);   // a reply not read here comes first
    assert.deepEqual(await headings(tab), [ui('list.status.unread.title')]);   // nothing is asked of the owner
    const seen = '#list .item[data-id="s-seen"]';
    assert.ok((await tab.getAttribute(`${seen} .dot`, 'class'))!.includes('shell'));
    assert.ok((await tab.innerText(`${seen} .meta`)).includes(ui('session.state.shell')));
  });

  test('silent mesh agent with verified cpu stays in actives', async () => {
    const tab = await boards.open([]);
    // codex's "idle" only means its rollout was not written lately (a long tool call): CPU decides,
    // and a sustained load (two consecutive 10 s windows at or above 5 % of a core) keeps it active.
    await tab.evaluate(() => {
      data.mesh = [{id: 'quiet', name: 'quiet', kind: 'mesh', cwd: '/tmp', cmd: 'codex',
        created: 1, activity: 1, attached: 0, rank: null, agent: {type: 'codex', status: 'idle', updated: 1}}];
      data.external = [];
      const sample = (now: number, start: number) => ({sessions: [{name: 'quiet', created: 1, source: 'mesh',
        lifecycle: 'active', agent_type: 'codex', metrics: {cpu_percent: {
          state: 'derived', source: 'procfs-stat', value: 65, observed_at: now,
          window: {start, end: start + 10}, reason: null}}}]});
      data.management = sample(990, 0);
      activityRanking = MeshSessionActivity.update(null, data.mesh, data.management, 990);
      data.management = sample(1000, 10);
      activityRanking = MeshSessionActivity.update(activityRanking, data.mesh, data.management, 1000);
      renderList();
    });
    assert.deepEqual(await ids(tab, 'busy'), ['quiet']);
    assert.ok((await tab.innerText('#list .busy-section .item[data-id="quiet"]')).includes(ui('session.state.busy')));
    await tab.evaluate(() => {
      data.management.sessions[0].metrics.cpu_percent = {
        state: 'unknown', source: 'procfs-stat', value: null, observed_at: null,
        window: null, reason: 'association-changed'};
      activityRanking = MeshSessionActivity.update(activityRanking, data.mesh, data.management, 1010);
      renderList();
    });
    assert.deepEqual(await ids(tab, 'busy'), ['quiet']);   // prior confirmed work survives one missing sample
  });

  for (const phone of [false, true]) {
    test(`actives do not move under a list interaction (phone=${phone})`, async () => {
      const tab = await boards.open([], phone ? PHONE : {});
      if (phone) await tab.click('#btn-menu');
      await tab.evaluate(() => {
        const row = (id: string, updated: number) => ({id, name: id, kind: 'mesh', cwd: '/tmp', cmd: 'codex',
          created: 1, activity: 1, attached: 0, rank: null, agent: {type: 'codex', status: 'busy', updated}});
        data.mesh = [row('first', 2), row('second', 1)];
        data.external = [];
        activityRanking = MeshSessionActivity.update(null, data.mesh, null, 1000);
        renderList();
      });
      assert.deepEqual(await ids(tab, 'busy'), ['first', 'second']);
      await tab.focus('#list .busy-section .item[data-id="first"]');
      await tab.evaluate(() => {
        data.mesh.push({id: 'third', name: 'third', kind: 'mesh', cwd: '/tmp', cmd: 'codex',
          created: 1, activity: 1, attached: 0, rank: null, agent: {type: 'codex', status: 'busy', updated: 100}});
        activityRanking = MeshSessionActivity.update(activityRanking, data.mesh, null, 1004);
        renderList();
      });
      assert.deepEqual(await ids(tab, 'busy'), ['first', 'second']);
      await tab.focus('#filter');
      await tab.waitForFunction(() => document.querySelectorAll('#list .busy-section .item').length === 3);
      assert.deepEqual(await ids(tab, 'busy'), ['first', 'second', 'third']);
      const notice = tab.locator('#active-order-status');
      assert.equal(await notice.getAttribute('role'), 'status');
      assert.equal(await notice.getAttribute('aria-live'), 'polite');
      assert.equal(await notice.getAttribute('hidden'), null);
      await tab.waitForFunction(() => document.querySelector('#active-order-status')!.textContent!.length > 0);
      assert.equal(await notice.innerText(), ui('list.activeOrderUpdated'));
      await tab.evaluate(() => {
        document.querySelector('#list .busy-section .item[data-id="second"]')!
          .dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
        data.mesh.push({id: 'fourth', name: 'fourth', kind: 'mesh', cwd: '/tmp', cmd: 'codex',
          created: 1, activity: 1, attached: 0, rank: null, agent: {type: 'codex', status: 'busy', updated: 200}});
        activityRanking = MeshSessionActivity.update(activityRanking, data.mesh, null, 1008);
        renderList();
      });
      assert.deepEqual(await ids(tab, 'busy'), ['first', 'second', 'third']);
      await tab.evaluate(() => { document.dispatchEvent(new PointerEvent('pointerup', {bubbles: true})); });
      await tab.waitForFunction(() => document.querySelectorAll('#list .busy-section .item').length === 4);
      assert.deepEqual(await ids(tab, 'busy'), ['first', 'second', 'third', 'fourth']);
    });
  }
});
