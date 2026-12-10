// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// History finds closed Mesh conversations by original and renamed labels. Replaces
// tests/browser/test_recently_closed.py. The Python test stubbed the server's outside-session
// discovery in process; here the server runs in a scratch HOME that holds no agent session, so
// nothing real is inspected. Needs MESH_CHROMIUM, MESH_PTYHOST_CMD and MESH_MESH_HISTORY_CMD.
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import {Batch0Mesh, goto, skip, ui} from './browser-fixtures/batch0-harness.ts';

declare const data: {now?: number; mesh: {id: string; label?: string}[]; external: {agent: {session_id: string}}[]};
declare function setTab(tab: string): void;
declare function pollHistory(): void;
declare let histLoadedAt: number;
declare let histLoading: Promise<unknown> | null;
declare let inventoryLoaded: boolean;
declare let restoringWorkspace: boolean;
declare const inventoryPoller: {stop(): void} | null;

const SID = '01900000-0000-0000-0000-000000000123';

describe('recently closed', {skip}, () => {
  let mesh: Batch0Mesh;
  before(async () => { mesh = new Batch0Mesh(); await mesh.start(); });
  after(async () => { await mesh?.stop(); });

  for (const width of [390, 1200]) for (const agent of ['codex', 'claude']) {
    test(`recent mesh conversation names and resume (${agent}, ${width}px)`, async () => {
      const page = await mesh.page({viewport: {width, height: 850}});
      await mesh.signInContext(page.context());
      const transcript = {agent, id: SID, name: 'Transcript title', cwd: '/tmp', n_user: 2, n_assistant: 1,
        updated: 100, started: 90, tin: 0, tout: 0, tcr: 0, tcw: 0};
      const binding = {name: 'continuous-audit-codex', label: 'Security now',
        aliases: ['continuous-audit-codex', 'Previous security', 'Security now'],
        agent, sid: SID, created: 1, seen: 101, closed_at: 101};
      const historyReply = (route: import('playwright-core').Route) => route.fulfill({json: {gen: 1, full: true,
        sessions: [transcript], gone: [], indexing: false, mesh_names: [binding]}});
      await page.route('**/api/history', historyReply);
      await page.route('**/api/history?gen=*', historyReply);
      await page.route(`**/api/history/${agent}/${SID}`, route => route.fulfill({json: {...transcript,
        mesh_name: binding.name, mesh_label: binding.label, mesh_aliases: binding.aliases}}));
      await page.route('**/api/history/search?*', route => route.fulfill({json: []}));
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch();
        const body = await response.json() as {external: unknown[]};
        const other = agent === 'codex' ? 'claude' : 'codex';
        body.external = [{id: 'collision-other-agent', name: 'collision-other-agent', kind: 'external', host: 'SSH',
          pid: 424242, cwd: '/tmp', cmd: other, tty: '/dev/pts/9',
          agent: {type: other, session_id: SID, status: 'idle', updated: 100}}];
        await route.fulfill({response, json: body});
      });
      await goto(page, `${mesh.base}/`);
      await page.waitForFunction(() => typeof data.now === 'number');
      await page.evaluate(() => { setTab('hist'); document.body.classList.add('drawer'); });
      await page.locator('#hlist').getByText(ui('history.recentlyClosed')).waitFor();
      assert.equal(await page.evaluate(sid => data.external[0]!.agent.session_id === sid, SID), true);
      for (const query of ['continuous-audit-codex', 'Previous security', 'Security now']) {
        await page.locator('#filter').fill(query);
        assert.equal(await page.locator('#hlist .hitem').count(), 2);
        assert.equal(await page.locator('#hlist .hitem').first().locator('.name').innerText(), 'Security now');
      }
      await page.locator('#hlist .hitem').first().click();
      await page.locator('.card.hist h2').getByText('Security now', {exact: true}).waitFor();
      const requests: unknown[] = [];
      await page.route('**/api/history/resume', route => {
        requests.push(route.request().postDataJSON());
        return route.fulfill({status: 503, body: 'fixture: launch unavailable'});
      });
      const response = page.waitForResponse(reply => reply.url().endsWith('/api/history/resume'), {timeout: 5000});
      await page.locator('[data-hact="resume"]').click();
      await response;
      assert.deepEqual(requests, [{agent, id: SID}]);
    });
  }

  test('unknown closed session is visible but not resumable', async () => {
    const page = await mesh.page();
    await mesh.signInContext(page.context());
    const binding = {name: 'closed-shell', label: 'Shell work', aliases: ['closed-shell'], agent: null, sid: null,
      created: 1, seen: 101, closed_at: 101};
    await page.route('**/api/history*', route => route.fulfill({json: {gen: 1, full: true, sessions: [], gone: [],
      indexing: false, mesh_names: [binding]}}));
    await goto(page, `${mesh.base}/`);
    await page.evaluate(() => { setTab('hist'); document.body.classList.add('drawer'); });
    const item = page.locator('#hlist .hitem');
    await item.waitFor();
    assert.equal(await item.isDisabled(), true);
    // The label comes from the translation catalogue, which can still be loading when the item first
    // appears: wait for the text instead of reading it once.
    const expected = ui('history.recent.unidentified').split(' · ')[0]!;
    await page.waitForFunction(([text]) => document.querySelector('#hlist .hitem')?.textContent?.includes(text!),
      [expected], {timeout: 10000});
    assert.ok((await item.innerText()).includes(expected));
  });

  test('an unchanged History poll leaves the rendered list in place', async () => {
    const page = await mesh.page();
    await mesh.signInContext(page.context());
    let unchangedNext = false;
    let unchangedPayload = {gen: 1, names_gen: 'names-1', unchanged: true, names_unchanged: true,
      indexing: false, skipped: 0, degraded: false};
    let unchangedReply: (() => void) | undefined;
    await page.route('**/api/history*', async route => {
      if (unchangedNext) {
        unchangedNext = false;
        await route.fulfill({json: unchangedPayload});
        unchangedReply?.();
        return;
      }
      return route.fulfill({json: {gen: 1, names_gen: 'names-1', full: true, sessions: [{agent: 'codex', id: SID,
        name: 'Stable history row', cwd: '/tmp', updated: 100, started: 90, n_user: 1, n_assistant: 1,
        tin: 0, tout: 0, tcr: 0, tcw: 0}], gone: [], indexing: false, skipped: 0, degraded: false,
        mesh_names: []}});
    });
    await goto(page, `${mesh.base}/`);
    await page.waitForFunction(() => inventoryLoaded && !restoringWorkspace && inventoryPoller !== null);
    await page.evaluate(() => { setTab('hist'); document.body.classList.add('drawer'); });
    const row = page.locator('#hlist .hitem').filter({hasText: 'Stable history row'});
    await row.waitFor();
    await page.waitForFunction(() => histLoading === null);
    await page.evaluate(() => inventoryPoller?.stop());
    // Let the History tab's deferred render finish before observing mutations from the next poll.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.evaluate(() => {
      const list = document.querySelector('#hlist')!;
      (window as any).__historyListMutations = 0;
      (window as any).__historyRenderCalls = 0;
      new MutationObserver(records => {
        (window as any).__historyListMutations += records.filter(record => record.type === 'childList').length;
      }).observe(list, {childList: true, subtree: true});
      const render = (window as any).renderLists;
      (window as any).renderLists = (...args: unknown[]) => {
        (window as any).__historyRenderCalls += 1;
        return render(...args);
      };
    });
    const pollWith = async (payload: typeof unchangedPayload) => {
      unchangedPayload = payload;
      const response = new Promise<void>(resolve => { unchangedReply = resolve; });
      unchangedNext = true;
      await page.evaluate(() => { histLoadedAt = 0; pollHistory(); });
      await response;
      await page.waitForFunction(() => histLoading === null);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await pollWith({...unchangedPayload, indexing: true, skipped: 3, degraded: true});
    assert.ok((await page.locator('#hlist .meta').first().innerText()).includes(ui('history.indexing')));
    assert.equal(await page.locator('#hlist .hist-note').innerText(), ui('history.degraded'));
    assert.ok(await page.evaluate(() => (window as any).__historyListMutations) > 0);
    assert.ok(await page.evaluate(() => (window as any).__historyRenderCalls) > 0);

    await page.evaluate(() => {
      (window as any).__historyListMutations = 0;
      (window as any).__historyRenderCalls = 0;
    });
    await pollWith({...unchangedPayload});
    assert.equal(await page.evaluate(() => (window as any).__historyListMutations), 0);
    assert.equal(await page.evaluate(() => (window as any).__historyRenderCalls), 0);
    assert.equal(await row.count(), 1);
  });

  test('active session search includes previous mesh labels', async () => {
    await mesh.start_shell('alias-shell');
    const page = await mesh.page();
    await mesh.signInContext(page.context());
    await goto(page, `${mesh.base}/`);
    await page.waitForFunction(() => data.mesh.some(s => s.id === 'alias-shell'));
    for (const label of ['First label', 'Latest label']) {
      await page.evaluate(async text => {
        const r = await fetch('/api/organize', {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({op: 'rename', id: 'alias-shell', label: text})});
        if (!r.ok) throw new Error(await r.text());
      }, label);
    }
    await page.reload();
    await page.waitForFunction(() => data.mesh.some(s => s.label === 'Latest label'));
    await page.evaluate(() => { setTab('live'); document.body.classList.add('drawer'); });
    for (const query of ['alias-shell', 'First label', 'Latest label']) {
      await page.locator('#filter').fill(query);
      assert.ok(await page.locator('#list .item[data-id="alias-shell"]').count() > 0);
    }
  });
});
