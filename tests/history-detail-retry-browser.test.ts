// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A failed History detail is retried by an explicit same-item sidebar click.
// Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
import assert from 'node:assert/strict';
import {after, afterEach, before, describe, test} from 'node:test';
import type {Browser, BrowserContext, Locator, Page} from 'playwright-core';
import {closeContexts, gate, gotoOk, launchBrowser, signedContext, skip, ui} from './browser-fixtures/batch2-support.ts';
import {TerminalMesh} from './terminal-browser-lib.ts';

declare const active: unknown;
declare const panes: unknown[];
declare function setTab(name: string): void;
declare function refresh(): void;

const SID = '01900000-0000-0000-0000-000000000456';
const KEY = `h:codex:${SID}`;
const TRANSCRIPT = {agent: 'codex', id: SID, name: 'Retry conversation', cwd: '/tmp', n_user: 2, n_assistant: 1,
  updated: 100, started: 90, tin: 0, tout: 0, tcr: 0, tcw: 0};

describe('history detail retry', {skip}, () => {
  const mesh = new TerminalMesh();
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  before(async () => { await mesh.start(); browser = await launchBrowser(); });
  after(async () => { await browser?.close(); await mesh.stop(); });
  afterEach(async () => { await closeContexts(contexts); });

  /** `detail` is routed before the page loads; the sidebar shows the History row of the transcript. */
  async function prepareHistory(detail: Parameters<Page['route']>[1]): Promise<{page: Page; item: Locator}> {
    const context = await signedContext(browser, mesh);
    contexts.push(context);
    const page = await context.newPage();
    await page.route(`**/api/history/codex/${SID}`, detail);
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      const body = await response.json();
      body.external = [];
      body.mesh = [];
      await route.fulfill({response, json: body});
    });
    const history = (route: Parameters<Parameters<Page['route']>[1]>[0]) =>
      route.fulfill({json: {gen: 1, full: true, sessions: [TRANSCRIPT], gone: [], indexing: false}});
    await page.route('**/api/history', history);
    await page.route('**/api/history?*', history);
    await gotoOk(page, `${mesh.base}/`);
    // Navigation's load event precedes the asynchronous initial inventory and pane restoration.
    // A sidebar row alone is not proof that it can open.
    await page.waitForFunction(() => !!active && panes.length > 0);
    await page.evaluate(() => { setTab('hist'); document.body.classList.add('drawer'); });
    const item = page.locator(`#hlist .item[data-id="${KEY}"]`).first();
    await item.waitFor();
    return {page, item};
  }

  for (const status of [404, 503]) {
    test(`a failed detail (${status}) retries on the same sidebar item`, async () => {
      const calls: string[] = [];
      const {page, item} = await prepareHistory(async route => {
        calls.push(route.request().url());
        if (calls.length === 1) await route.fulfill({status, body: `fixture detail failure ${status}`});
        else await route.fulfill({json: {...TRANSCRIPT, recap: 'Recovered full detail'}});
      });
      await item.click();
      await page.locator('.card.hist').getByText(`fixture detail failure ${status}`).waitFor();
      // Inventory refresh is not an implicit network retry.
      await page.evaluate(() => refresh());
      assert.equal(calls.length, 1);
      await page.evaluate(() => document.body.classList.add('drawer'));
      await item.click();
      await page.locator('.card.hist .recap').getByText('Recovered full detail').waitFor({timeout: 1500});
      assert.equal(calls.length, 2);
      // Once loaded, the same explicit click retains successful detail cache.
      await page.evaluate(() => document.body.classList.add('drawer'));
      await item.click();
      assert.equal(calls.length, 2);
    });
  }

  test('a pending detail is not duplicated by a repeated sidebar click', async () => {
    const calls: string[] = [];
    const release = gate();
    const {page, item} = await prepareHistory(async route => {
      calls.push(route.request().url());
      await release.wait;
      await route.fulfill({json: {...TRANSCRIPT, recap: 'Single pending detail'}});
    });
    await item.click();
    await page.locator('.card.hist').getByText(ui('hist.loading')).waitFor();
    for (let round = 0; round < 3; round += 1) {
      await page.evaluate(() => document.body.classList.add('drawer'));
      await item.click();
    }
    assert.equal(calls.length, 1);
    try {
      await page.evaluate(key => (active as {showHist(id: string): Promise<void>}).showHist(key), KEY);
      assert.equal(await page.locator('.card.hist [data-hact^="resume"]').count(), 0);
      assert.equal(await page.locator('.card.hist').getByText(ui('hist.loading')).count(), 1);
    } finally { release.open(); }
    await page.locator('.card.hist .recap').getByText('Single pending detail').waitFor();
    assert.equal(calls.length, 1);
  });
});
