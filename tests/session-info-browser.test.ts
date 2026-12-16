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
      await frenchPage.locator('.pane.active .p-provenance > summary').click();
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

// A forge watch row carries the grant it revokes (`revoke`) and, when the server approved it on its
// own, `automatic: true`, and when its watch is not active yet, `notWatchingYet: true`, shown as "not
// watching yet" beside the stop control (docs/sessions-api.md, Session Info rows); a stopped row carries the grant
// it resumes (`resume`) instead, and a row stopped because its event history is full carries
// `limitReached: true` and no grant, shown as "stopped: event limit reached" without any control.
// The page shows the note and a "Stop watching" button that asks
// first, posts `{}` to the grant's revoke route, then reloads Info; a stopped row is marked stopped
// with a "Resume watching" button that posts `{}` to the resume route. A failure leaves an error
// line under the row. The rows and the routes are the browser's own here (page.route), so the page
// is checked against the wire contract alone.
test('a forge watch row offers a confirmed "Stop watching", then "Resume watching"',
  {skip, timeout: 60_000}, async () => {
    assert.ok(CHROMIUM, 'Chromium is required');
    const {sessionInfoFixture} = await import('./session-info-lib.ts');
    const fixture = await sessionInfoFixture(false);
    const {origin, token} = fixture;
    const grant = 'c'.repeat(32);
    const watch = {label: 'Watch example/project#42', url: 'https://github.com/example/project/pull/42',
      revoke: grant, automatic: true};
    const plain = {label: 'Guide', url: docs + '/guide', revoke: '../not a grant', automatic: 'yes',
      resume: 'not a grant either', notWatchingYet: true};
    // approved, its baseline read failed: not watching yet, and it can be stopped
    const waiting = {label: 'Watch example/project#43', url: 'https://github.com/example/project/pull/43',
      revoke: 'd'.repeat(32), notWatchingYet: true};
    // stopped because its event history is full: marked so, without any control
    const full = {label: 'Watch example/project#44', url: 'https://github.com/example/project/pull/44',
      limitReached: true};
    const restartPending = {label: 'Watch example/project#45', url: 'https://github.com/example/project/pull/45',
      restartPending: true};
    const stopped = {label: watch.label, url: watch.url, resume: grant};
    // The flags are ignored beside an active grant's stop control.
    let rows: object[] = [{...watch, limitReached: true, restartPending: true}, plain, waiting, full, restartPending];
    let answer = 500;
    const revokes: {url: string; body: string | null; method: string; type: string | undefined}[] = [];
    const resumes: typeof revokes = [];
    let browser;
    try {
      browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
      const context = await browser.newContext({locale: 'en-US'});
      await context.route('**/api/session-info?**', route => route.fulfill({
        status: 200, contentType: 'application/json', headers: {'Cache-Control': 'no-store'},
        body: JSON.stringify({rows}),
      }));
      await context.route('**/api/forge-watch/grants/*/revoke', async route => {
        const request = route.request();
        revokes.push({url: new URL(request.url()).pathname, body: request.postData(), method: request.method(),
          type: request.headers()['content-type']});
        if (answer === 200) rows = [stopped, plain];
        await route.fulfill({status: answer, contentType: 'application/json',
          body: answer === 200 ? '{"ok":true}' : '{"error":"storage"}'});
      });
      await context.route('**/api/forge-watch/grants/*/resume', async route => {
        const request = route.request();
        resumes.push({url: new URL(request.url()).pathname, body: request.postData(), method: request.method(),
          type: request.headers()['content-type']});
        if (answer === 200) rows = [{...watch, automatic: false}, plain];
        await route.fulfill({status: answer, contentType: 'application/json',
          body: answer === 200 ? '{"ok":true}' : '{"error":"storage"}'});
      });
      const page = await openSession(context, origin, token);
      const dialogs: string[] = [];
      let accept = false;
      page.on('dialog', dialog => {
        dialogs.push(dialog.message());
        void (accept ? dialog.accept() : dialog.dismiss());
      });
      const disclosure = page.locator('.pane.active .p-provenance');
      await disclosure.getByLabel('Pane identity', {exact: true}).click();
      const links = disclosure.getByRole('list', {name: 'Session links'});
      const row = links.locator('li').filter({has: page.getByRole('link', {name: watch.label})});
      await row.waitFor();
      assert.match(await row.innerText(), /approved automatically/);
      const stop = row.getByRole('button', {name: `Stop watching ${watch.label}`, exact: true});
      assert.equal(await stop.innerText(), 'Stop watching');
      assert.ok(await stop.evaluate(button => parseFloat(getComputedStyle(button).fontSize) > 0), 'Stop watching renders visible text');
      assert.ok(await stop.evaluate(button => button.getBoundingClientRect().height >= 44), 'Stop watching has a 44px touch target');
      // Neither an invalid grant id nor a non-boolean flag gives the other row a control or a note.
      const other = links.locator('li').filter({has: page.getByRole('link', {name: 'Guide', exact: true})});
      assert.equal(await other.getByRole('button').count(), 0);
      assert.doesNotMatch(await other.innerText(), /approved automatically/);
      assert.doesNotMatch(await other.innerText(), /not watching yet/);
      assert.doesNotMatch(await row.innerText(), /not watching yet/);
      const pendingRow = links.locator('li').filter({has: page.getByRole('link', {name: waiting.label})});
      assert.match(await pendingRow.innerText(), /not watching yet/);
      assert.equal(await pendingRow.getByRole('button', {name: `Stop watching ${waiting.label}`, exact: true}).count(), 1);
      const fullRow = links.locator('li').filter({has: page.getByRole('link', {name: full.label})});
      assert.match(await fullRow.innerText(), /stopped: event limit reached/);
      assert.equal(await fullRow.getByRole('button').count(), 0);
      assert.doesNotMatch(await row.innerText(), /event limit reached/);
      const restartRow = links.locator('li').filter({has: page.getByRole('link', {name: restartPending.label})});
      assert.match(await restartRow.innerText(), /stopped: restart awaiting approval/);
      const disabledResume = restartRow.getByRole('button', {name: `Resume watching ${restartPending.label}`, exact: true});
      assert.equal(await disabledResume.isDisabled(), true);
      assert.doesNotMatch(await row.innerText(), /restart awaiting approval/);

      // Dismissed: nothing is posted.
      await stop.click();
      assert.deepEqual(dialogs, [`Stop watching ${watch.label}? The agent will no longer receive its comments and status events until you resume watching it.`]);
      await page.waitForTimeout(300);
      assert.deepEqual(revokes, []);

      // Confirmed but refused by the server: an error line, the row stays.
      accept = true;
      await stop.click();
      await row.getByRole('alert').waitFor();
      assert.equal(await row.getByRole('alert').innerText(), 'Watching could not be stopped; try again.');
      assert.deepEqual(revokes, [{url: `/api/forge-watch/grants/${grant}/revoke`, body: '{}', method: 'POST',
        type: 'application/json'}]);
      assert.equal(await stop.isEnabled(), true);

      // Confirmed and accepted: Info reloads and the row stays, marked stopped, with "Resume watching".
      answer = 200;
      await stop.click();
      const resume = row.getByRole('button', {name: `Resume watching ${watch.label}`, exact: true});
      await resume.waitFor();
      assert.equal(revokes.length, 2);
      assert.equal(await resume.innerText(), 'Resume watching');
      assert.ok(await resume.evaluate(button => parseFloat(getComputedStyle(button).fontSize) > 0), 'Resume watching renders visible text');
      assert.ok(await resume.evaluate(button => button.getBoundingClientRect().height >= 44), 'Resume watching has a 44px touch target');
      assert.equal(await row.getByRole('button', {name: /^Stop watching/}).count(), 0);
      assert.match(await row.innerText(), /stopped/);
      assert.doesNotMatch(await row.innerText(), /approved automatically/);
      assert.equal(await other.getByRole('button').count(), 0);
      assert.equal(dialogs.length, 3);

      // Resume asks nothing; refused by the server: an error line, the row stays stopped.
      answer = 500;
      await resume.click();
      await row.getByRole('alert').waitFor();
      assert.equal(await row.getByRole('alert').innerText(), 'Watching could not be resumed; try again.');
      assert.deepEqual(resumes, [{url: `/api/forge-watch/grants/${grant}/resume`, body: '{}', method: 'POST',
        type: 'application/json'}]);
      assert.equal(await resume.isEnabled(), true);
      assert.equal(dialogs.length, 3);

      // Accepted: Info reloads and the row is active again, with "Stop watching".
      answer = 200;
      await resume.click();
      await row.getByRole('button', {name: `Stop watching ${watch.label}`, exact: true}).waitFor();
      assert.equal(resumes.length, 2);
      assert.equal(await row.getByRole('button', {name: /^Resume watching/}).count(), 0);
      assert.doesNotMatch(await row.innerText(), /stopped/);
      assert.equal(await links.getByRole('link', {name: 'Guide', exact: true}).count(), 1);

      // Stopped elsewhere (404) while Info reloads the same rows: the control is usable again.
      answer = 404;
      await row.getByRole('button', {name: `Stop watching ${watch.label}`, exact: true}).click();
      const deadline = Date.now() + 5_000;
      while (revokes.length < 3 || !(await row.getByRole('button', {name: /^Stop watching/}).isEnabled())) {
        assert.ok(Date.now() < deadline, 'the reload restores the control');
        await page.waitForTimeout(50);
      }
      assert.equal(await row.getByRole('alert').count(), 0);
    } finally {
      try { await browser?.close(); } finally { await fixture.close(); }
    }
  });

test('Session Info keeps same-URL forge watches distinct by account and grant',
  {skip, timeout: 60_000}, async () => {
    const {sessionInfoFixture} = await import('./session-info-lib.ts');
    const fixture = await sessionInfoFixture(false);
    const {origin, token} = fixture;
    const label = 'Watch example/project#42';
    const url = 'https://github.com/example/project/pull/42';
    const workGrant = 'a'.repeat(32);
    const communityGrant = 'b'.repeat(32);
    const work = {label, url, account: 'work_a-9', revoke: workGrant};
    const community = {label, url, account: 'community', revoke: communityGrant};
    let rows: object[] = [community, work];
    const actions: {path: string; body: string | null}[] = [];
    let browser;
    try {
      browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
      const context = await browser.newContext({locale: 'en-US'});
      await context.route('**/api/session-info?**', route => route.fulfill({
        status: 200, json: {rows}, headers: {'Cache-Control': 'no-store'},
      }));
      await context.route('**/api/forge-watch/grants/*/*', async route => {
        const path = new URL(route.request().url()).pathname;
        actions.push({path, body: route.request().postData()});
        const stopped = {label, url, account: work.account, resume: workGrant};
        rows = [community, path.endsWith('/revoke') ? stopped : work];
        await route.fulfill({status: 200, json: {ok: true}});
      });
      const page = await openSession(context, origin, token);
      page.on('dialog', dialog => {
        assert.match(dialog.message(), /with account “work_a-9”/);
        void dialog.accept();
      });
      const disclosure = page.locator('.pane.active .p-provenance');
      await disclosure.getByLabel('Pane identity', {exact: true}).click();
      const links = disclosure.getByRole('list', {name: 'Session links'});
      const workRow = links.getByRole('listitem').filter({hasText: 'Account: work_a-9'});
      const communityRow = links.getByRole('listitem').filter({hasText: 'Account: community'});
      const workLink = workRow.getByRole('link', {name: label, exact: true});
      const communityLink = communityRow.getByRole('link', {name: label, exact: true});
      assert.equal(await workLink.getAttribute('href'), url);
      assert.equal(await communityLink.getAttribute('href'), url);

      // Re-render both rows in a different order with the work account's link focused.
      await workLink.focus();
      rows = [work, community];
      await page.evaluate('active.refreshSessionInfo()');
      assert.equal(await workLink.evaluate(link => link === document.activeElement), true);

      const stop = workRow.getByRole('button', {name: `Stop watching ${label} with account “work_a-9”`});
      const communityStop = communityRow.getByRole('button', {name: `Stop watching ${label} with account “community”`});
      await stop.click();
      const resume = workRow.getByRole('button', {name: `Resume watching ${label} with account “work_a-9”`});
      await resume.waitFor();
      assert.equal(await communityStop.getAttribute('data-revoke'), communityGrant);
      await resume.click();
      await stop.waitFor();
      assert.deepEqual(actions, [
        {path: `/api/forge-watch/grants/${workGrant}/revoke`, body: '{}'},
        {path: `/api/forge-watch/grants/${workGrant}/resume`, body: '{"account":"work_a-9"}'},
      ]);
      assert.equal(await communityStop.getAttribute('data-revoke'), communityGrant);
    } finally {
      try { await browser?.close(); } finally { await fixture.close(); }
    }
  });
