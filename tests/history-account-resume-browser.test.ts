// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {chromium, type Browser} from 'playwright-core';
import {startMesh, type Mesh} from './mesh-server-lib.ts';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM || '';
const skip = chrome ? false : process.env.MESH_REQUIRE_BROWSER ? false : 'MESH_CHROMIUM not set';
let browser: Browser, mesh: Mesh;
before(async () => {
  if (skip) return;
  mesh = await startMesh('history-account-resume-');
  browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
});
after(async () => { await browser?.close(); await mesh?.stop(); });

const sid = '0a1b2c3d-1111-2222-3333-444455556666';
declare const hist: {list: {n_user: number}[]};
declare function renderHistList(): void;
declare function addPin(agent: string, id: string, label: string, guessed?: boolean, scope?: string): Promise<void> | void;
const summary = (agent: string, id: string) => ({agent, id, cwd: '/tmp', branch: '', version: '', title: 'Fixture',
  name: '', recap: '', first: 'hello', last_user: 'hello', last_assistant: 'hi', started: 1000, updated: 2000,
  n_user: 1, n_assistant: 1, models: [], tin: 0, tout: 0, tcr: 0, tcw: 0, web: 0, bytes: 10, source: '',
  resumable: true, deletable: true});

for (const [locale, label] of [['en-US', 'Default account'], ['fr-FR', 'Compte par défaut']] as const)
  test(`History resume offers the accounts holding the conversation (${locale})`, {skip}, async () => {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}, locale, serviceWorkers: 'block'});
    try {
      const page = await context.newPage();
      const resumes: unknown[] = [];
      let accounts: unknown[] | null = [{id: 'work', label: 'Work'}];
      let inDefault = true;
      await page.route(/\/api\/history(\?.*)?$/, route => route.fulfill({json: {gen: 5, full: true, gone: [],
        indexing: false, degraded: false, skipped: 0, names_gen: 'x', names_unchanged: false, mesh_names: [],
        sessions: [summary('claude', sid)]}}));
      await page.route(`**/api/history/claude/${sid}`, route => route.fulfill({json: {
        ...summary('claude', sid), summary: '', path: '/x',
        ...(accounts ? {accounts, in_default_account: inDefault} : {})}}));
      await page.route('**/api/history/resume', route => {
        resumes.push(route.request().postDataJSON());
        return route.fulfill({status: 409, body: 'refused by fixture'});
      });
      await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
      await page.goto(`${mesh.base}/`);
      page.on('dialog', dialog => dialog.dismiss());
      const open = async () => {
        await page.locator('#panes .pane').first().waitFor();
        await page.locator('#tab-hist').click();
        // A listing can refresh after pointerdown but before the matching pointerup.
        await page.locator('#hlist').evaluate((row, change) => {
          row.addEventListener('pointerdown', () => {
            if (change) hist.list[0]!.n_user++;
            renderHistList();
          }, {once: true, capture: true});
        }, locale === 'fr-FR');
        await page.locator('#hlist .hitem').first().click();
      };
      await open();
      const select = page.locator('.card.hist select[data-hist-account]');
      await select.waitFor();
      if (locale === 'fr-FR') await page.waitForFunction(() =>
        document.querySelector('#hlist .hitem .meta')?.textContent?.includes('3'));
      if (locale === 'en-US') {
        // A release outside the browser can leave no pointerup or blur event.
        await page.locator('#hlist .hitem').first().evaluate(button => {
          button.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, isPrimary: true, pointerId: 99}));
          hist.list[0]!.n_user++;
          renderHistList();
        });
        await page.waitForFunction(() => document.querySelector('#hlist .hitem .meta')?.textContent?.includes('3'));
      }
      assert.deepEqual(await select.locator('option').allTextContents(), [label, 'Work']);
      await page.locator('.card.hist [data-hact="resume"]').click();
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('.card.hist [data-hact="resume"]')?.disabled);
      assert.deepEqual(resumes[0], {agent: 'claude', id: sid}, 'no choice is the default account');
      await select.selectOption('work');
      await page.evaluate(() => addPin('codex', '01a162e0-89bf-75d2-93db-abc74e04973f', 'Other session', false, 'device'));
      assert.equal(await page.locator('.card.hist select[data-hist-account]').inputValue(), 'work',
        'a history redraw caused by pin feedback keeps the selected Resume account');
      await page.locator('.card.hist [data-hact="resume"]').click();
      await page.waitForTimeout(300);
      assert.deepEqual(resumes[1], {agent: 'claude', id: sid, account: 'work'});
    } finally {
      await context.close();
    }
  });

test('History resume shows no account choice without another home, and no default when it is absent', {skip}, async () => {
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, locale: 'en-US', serviceWorkers: 'block'});
  try {
    const page = await context.newPage();
    await page.route(/\/api\/history(\?.*)?$/, route => route.fulfill({json: {gen: 5, full: true, gone: [],
      indexing: false, degraded: false, skipped: 0, names_gen: 'x', names_unchanged: false, mesh_names: [],
      sessions: [summary('claude', sid)]}}));
    let detail: Record<string, unknown> = {};
    await page.route(`**/api/history/claude/${sid}`, route => route.fulfill({json: {
      ...summary('claude', sid), summary: '', path: '/x', ...detail}}));
    await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
    await page.goto(`${mesh.base}/`);
    await page.locator('#tab-hist').click();
    await page.locator('#hlist .hitem').first().click();
    await page.locator('.card.hist [data-hact="resume"]').waitFor();
    assert.equal(await page.locator('[data-hist-account]').count(), 0);
    detail = {accounts: [{id: 'work', label: 'Work'}], in_default_account: false};
    await page.reload();
    await page.locator('#tab-hist').click();
    await page.locator('#hlist .hitem').first().click();
    const select = page.locator('.card.hist select[data-hist-account]');
    await select.waitFor();
    assert.deepEqual(await select.locator('option').allTextContents(), ['Work']);
  } finally {
    await context.close();
  }
});
