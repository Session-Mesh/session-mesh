// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {chromium, type BrowserContext} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

// This end-to-end test needs Chromium, the MESH_NATIVE_PTYHOST and the native test frontend.
// The full local gate supplies all three. The browser-only CI shards supply no mesh-web probe.
const CHROMIUM = process.env.MESH_CHROMIUM || '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'set MESH_CHROMIUM to exercise Session Info' : false;
const docs = 'https://docs.example.test';
const tooltip = '<img src=broken onerror=alert(1)>';
declare function refresh(): Promise<unknown>;

async function openSession(ctx: BrowserContext, origin: string, token: string) {
  const login = await ctx.request.post(origin + '/login', {form: {token}});
  assert.ok(login.ok());
  const page = await ctx.newPage();
  await page.goto(origin);
  await page.locator('#list .item[data-id="info-first"]').click();
  await page.waitForFunction('active?.id === "info-first" && sessionInfoInventoryReady');
  return page;
}

test('native Session Info renders synthetic links, follows the pane and refreshes authorization',
  {skip, timeout: 60_000}, async () => {
    assert.ok(CHROMIUM, 'Chromium is required');
    const {sessionInfoFixture} = await import('./session-info-lib.ts');
    const fixture = await sessionInfoFixture();
    const {origin, token, flag} = fixture;
    let browser;
    try {
      browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
      const context = await browser.newContext({locale: 'en-US'});
      const outbound: string[] = [];
      const infoRequests: string[] = [];
      context.on('request', request => {
        if (new URL(request.url()).pathname === '/api/session-info') infoRequests.push(request.url());
      });
      await context.route(`${docs}/**`, async route => {
        outbound.push(route.request().url());
        await route.fulfill({body: 'Synthetic documentation'});
      });
      const page = await openSession(context, origin, token);
      assert.deepEqual(infoRequests, []);
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
        configurable: true, value: {writeText: async (name: string) => { document.body.dataset.copiedSession = name; }},
      }));
      const pane = page.locator('.pane.active');
      const disclosure = pane.locator('.p-provenance');
      const summary = disclosure.getByLabel('Pane identity', {exact: true});
      const links = disclosure.getByRole('list', {name: 'Session links'});
      const link = links.getByRole('link', {name: 'Guide <info-first>', exact: true});
      const copy = disclosure.getByRole('button', {name: /copy.*session name/i});
      await summary.focus();
      await page.keyboard.press('Enter');
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), docs + '/guide/info-first');
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
      assert.equal(await link.getAttribute('title'), tooltip);
      const description = await link.getAttribute('aria-describedby');
      assert.ok(description);
      assert.equal(await links.locator(`[id="${description}"]`).textContent(), tooltip);
      assert.equal(await links.locator('img, script').count(), 0);
      assert.equal(await links.getByRole('link', {name: 'Reference'}).getAttribute('aria-describedby'), null);
      assert.equal(await links.getByRole('link').count(), 2);
      assert.deepEqual(outbound, []);
      await page.keyboard.press('Tab');
      assert.ok(await copy.evaluate(el => document.activeElement === el));
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.body.dataset.copiedSession === 'info-first');
      await page.keyboard.press('Tab');
      assert.ok(await link.evaluate(el => document.activeElement === el));
      const element = await link.elementHandle();
      const refreshed = page.waitForResponse(response => response.url().includes('/api/session-info?'));
      await page.evaluate(() => refresh());
      await (await refreshed).finished();
      const focused = await element?.evaluate(el => ({
        same: document.activeElement === el, connected: el.isConnected,
        active: document.activeElement?.outerHTML.slice(0, 300),
      }));
      assert.ok(focused?.same, JSON.stringify(focused));
      const opened = context.waitForEvent('page');
      await page.keyboard.press('Enter');
      const popup = await opened;
      await popup.waitForURL(docs + '/guide/info-first');
      await popup.close();
      assert.deepEqual(outbound, [docs + '/guide/info-first']);

      await link.waitFor({timeout: 12_000});
      fs.unlinkSync(flag);
      await links.waitFor({state: 'hidden', timeout: 12_000});
      assert.ok(await disclosure.evaluate(el => (el as HTMLDetailsElement).open));
      const french = await browser.newContext({locale: 'fr-FR'});
      fs.writeFileSync(flag, '');
      const frenchPage = await openSession(french, origin, token);
      await frenchPage.locator('.pane.active .p-provenance summary').click();
      await frenchPage.getByRole('list', {name: 'Liens de la session'}).waitFor();
      await french.close();

      await link.waitFor({timeout: 12_000});
      const paused = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route('**/api/session-info?**', async route => {
        if (new URL(route.request().url()).searchParams.get('session') !== 'info-first') {
          await route.continue();
          return;
        }
        try {
          const response = await route.fetch();
          paused.resolve();
          await release.promise;
          await route.fulfill({response});
        } catch { /* The browser cancels the obsolete request. */ }
      });
      try {
        const obsolete = page.waitForEvent('requestfailed', {predicate: request =>
          request.url().includes('/api/session-info?') && new URL(request.url()).searchParams.get('session') === 'info-first'});
        await page.evaluate(() => refresh());
        await Promise.race([paused.promise, obsolete.then(() => { throw Error('request ended before the provider response'); })]);
        await page.locator('#list .item[data-id="info-second"]').click();
        await obsolete;
        assert.equal(await page.getByRole('link', {name: 'Guide <info-first>'}).count(), 0);
        release.resolve();
        if (!(await disclosure.evaluate(el => (el as HTMLDetailsElement).open))) await summary.click();
        await page.evaluate(() => refresh());
        const secondLink = links.getByRole('link', {name: 'Guide <info-second>'});
        await secondLink.waitFor();
        await secondLink.focus();
        await page.keyboard.press('Escape');
        assert.ok(await summary.evaluate(el => document.activeElement === el));
        assert.ok(!(await disclosure.evaluate(el => (el as HTMLDetailsElement).open)));
        assert.deepEqual(outbound, [docs + '/guide/info-first']);
      } finally { release.resolve(); }
    } finally {
      try { await browser?.close(); } finally { await fixture.close(); }
    }
  });
