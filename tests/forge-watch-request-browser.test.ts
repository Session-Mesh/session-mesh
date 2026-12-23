// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The forge watch request dialog in a real page: the listing's `forgeWatchRequests` opens
// #dlg-forge-watch-request for each request of a listed session (name and incarnation), naming the
// session, repository#number and host; Approve and Refuse post the decision, Later posts nothing,
// a 404 is said to be answered elsewhere, and a request that leaves the list closes the dialog.
// With `forgeWatch.autoApprove`, the Mailbox panel says requests are approved automatically.
// The server is a real one with real sessions; the forge fields of its listing, the decision route
// and the mailbox answer are the browser's own (page.route), so the page is checked against the
// wire contract alone (briefs/forge-watch-approval-653-contract.md, docs/sessions-api.md).
// Needs Chromium (MESH_CHROMIUM), the native PTY host and the native test front end, as
// tests/session-info-browser.test.ts.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chromium, type BrowserContext, type Page} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const CHROMIUM = process.env.MESH_CHROMIUM || '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'set MESH_CHROMIUM to exercise the forge watch dialog' : false;
declare function refresh(): Promise<unknown>;

const ID = (n: number) => n.toString(16).padStart(32, '0');

/** Wait until `ready` holds: the decision is posted after the dialog has closed. */
async function until(ready: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 10_000; !ready(); await new Promise(resolve => setTimeout(resolve, 50))) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

async function openSession(ctx: BrowserContext, origin: string, token: string): Promise<Page> {
  const login = await ctx.request.post(origin + '/login', {form: {token}});
  assert.ok(login.ok());
  const page = await ctx.newPage();
  await page.goto(origin);
  await page.locator('#list .item[data-id="info-first"]').click();
  await page.waitForFunction('active?.id === "info-first" && sessionInfoInventoryReady');
  return page;
}

test('the startup notice shows only known forge watch setup problems',
  {skip, timeout: 90_000}, async () => {
    const {sessionInfoFixture} = await import('./session-info-lib.ts');
    const fixture = await sessionInfoFixture(false);
    let browser;
    try {
      browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
      const context = await browser.newContext({locale: 'en-US'});
      let forgeWatch: object = {enabled: false, startupNotice: 'credentials-missing'};
      await context.route(url => url.pathname === '/api/sessions', async route => {
        const response = await route.fetch();
        await route.fulfill({response, json: {...await response.json(), forgeWatch}});
      });
      const login = await context.request.post(fixture.origin + '/login', {form: {token: fixture.token}});
      assert.ok(login.ok());
      const page = await context.newPage();
      await page.goto(fixture.origin);
      const notice = page.getByRole('status').locator('#forge-watch-startup-notice');
      await notice.waitFor();
      assert.match(await notice.innerText(),
        /Forge watch is off.*forge-watch\/tokens.*0700.*read-only token.*private file \(0600\).*github\.com.*restart mesh-web/s);
      const links = [
        ['Create a GitHub token', 'https://github.com/settings/personal-access-tokens/new'],
        ['Create a GitLab personal token', 'https://gitlab.com/-/user_settings/personal_access_tokens?scopes=read_api'],
      ] as const;
      for (const [name, href] of links) {
        const link = notice.getByRole('link', {name});
        assert.equal(await link.getAttribute('href', {timeout: 3000}), href);
        assert.equal(await link.getAttribute('target'), '_blank');
        assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
      }
      const show = async (settings: object) => { forgeWatch = settings; await page.evaluate(() => refresh()); };

      await show({enabled: false, startupNotice: 'credentials-directory'});
      assert.match(await notice.innerText(), /Forge watch is off.*writable only by that user.*restart mesh-web/);
      assert.equal(await notice.getByRole('link').count(), 0);
      await show({enabled: false, startupNotice: 'startup-failed'});
      assert.match(await notice.innerText(), /Forge watch failed to start.*startup logs/);
      assert.equal(await notice.getByRole('link').count(), 0);
      await show({enabled: true, autoApprove: false});
      assert.equal(await notice.isVisible(), false);
      await show({enabled: false, autoApprove: false});
      assert.equal(await notice.isVisible(), false);
      await show({enabled: false, startupNotice: 'unexpected-server-text'});
      assert.equal(await notice.isVisible(), false);
    } finally {
      await browser?.close();
      await fixture.close();
    }
  });

test('forge watch requests of listed sessions are asked in a dialog and decided',
  {skip, timeout: 90_000}, async () => {
    assert.ok(CHROMIUM, 'Chromium is required');
    const {sessionInfoFixture} = await import('./session-info-lib.ts');
    const fixture = await sessionInfoFixture(false);
    const {origin, token, first, second} = fixture;
    const forRecipient = (n: number, id: string, created: number) => ({
      id: ID(n), state: 'pending', recipient: {id, created, agent: 'codex'},
      request: `https://github.com/example/project/pull/${n}`,
      host: 'github.com', repository: 'example/project', number: n, created: 1797070000.5,
    });
    let pending: object[] = [];
    let autoApprove = false;
    const outcomes = new Map<string, number>();
    const decisions: {path: string; body: string | null; type: string | undefined}[] = [];
    let browser;
    try {
      browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
      const context = await browser.newContext({locale: 'en-US'});
      // This fixture injects forge approvals and their policy into the legacy inventory.
      await context.routeWebSocket('**/ws/control/events', socket => socket.close());
      await context.route(url => url.pathname === '/api/sessions', async route => {
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({response, json: {...body, forgeWatchRequests: pending,
          forgeWatch: {enabled: true, autoApprove}}});
      });
      await context.route('**/api/forge-watch/requests/*/decision', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        decisions.push({path, body: request.postData(), type: request.headers()['content-type']});
        const status = outcomes.get(path.split('/')[4]!) ?? 200;
        if (status !== 500) pending = pending.filter(item => (item as {id: string}).id !== path.split('/')[4]);
        await route.fulfill({status, contentType: 'application/json',
          body: status === 200 ? '{"ok":true}' : status === 404 ? '{"error":"not_found"}' : '{"error":"storage"}'});
      });
      const page = await openSession(context, origin, token);
      const dialog = page.locator('#dlg-forge-watch-request');
      const isOpen = () => dialog.evaluate((node: HTMLDialogElement) => node.open);
      const show = async (items: object[]) => { pending = items; await page.evaluate(() => refresh()); };

      // Requests of a session that is not listed, or of another incarnation, are never asked.
      await show([forRecipient(1, 'ghost', first), forRecipient(2, 'info-first', first + 1)]);
      await page.waitForTimeout(500);
      assert.equal(await isOpen(), false);

      // Approve: the description names the session, repository#number and host.
      await show([forRecipient(42, 'info-first', first)]);
      await page.locator('#dlg-forge-watch-request[open]').waitFor();
      assert.equal(await dialog.getByRole('heading').innerText(), 'An agent asks to watch a forge request');
      assert.equal(await page.locator('#forge-watch-request-description').innerText(),
        'The Mesh session “info-first” (codex) asks to watch example/project#42 on github.com. '
        + 'Once approved, its agent receives the comments and status events of that request.');
      assert.deepEqual(await dialog.getByRole('button').allInnerTexts(), ['Later', 'Refuse', 'Approve']);
      await dialog.getByRole('button', {name: 'Approve'}).click();
      await until(() => decisions.length === 1, 'the approval');
      assert.deepEqual(decisions, [{path: `/api/forge-watch/requests/${ID(42)}/decision`,
        body: '{"decision":"yes"}', type: 'application/json'}]);

      // The named choice still prompts under host auto-approval and the POST echoes its exact alias.
      autoApprove = true;
      await show([{...forRecipient(43, 'info-first', first), account: 'work_a-9'}]);
      await page.locator('#dlg-forge-watch-request[open]').waitFor();
      assert.match(await page.locator('#forge-watch-request-description').innerText(),
        /example\/project#43 on github.com with account “work_a-9”/);
      await dialog.getByRole('button', {name: 'Approve'}).click();
      await until(() => decisions.length === 2, 'the named approval');
      assert.deepEqual(decisions.at(-1), {path: `/api/forge-watch/requests/${ID(43)}/decision`,
        body: '{"decision":"yes","account":"work_a-9"}', type: 'application/json'});
      autoApprove = false;

      // Refuse, for the other listed session.
      await show([{...forRecipient(7, 'info-second', second), account: 'community'}]);
      await page.locator('#dlg-forge-watch-request[open]').waitFor();
      assert.match(await page.locator('#forge-watch-request-description').innerText(), /“info-second”.*example\/project#7/);
      await dialog.getByRole('button', {name: 'Refuse'}).click();
      await until(() => decisions.length === 3, 'the refusal');
      assert.deepEqual(decisions.at(-1), {path: `/api/forge-watch/requests/${ID(7)}/decision`,
        body: '{"decision":"no"}', type: 'application/json'});

      // Later posts nothing, and the request is not asked again at once.
      await show([{...forRecipient(8, 'info-first', first), account: 'community'}]);
      await page.locator('#dlg-forge-watch-request[open]').waitFor();
      await dialog.getByRole('button', {name: 'Later'}).click();
      await page.evaluate(() => refresh());
      await page.waitForTimeout(500);
      assert.equal(await isOpen(), false);
      assert.equal(decisions.length, 3);

      // A 404 answer is said to be answered elsewhere.
      outcomes.set(ID(9), 404);
      await show([forRecipient(9, 'info-first', first)]);
      await page.locator('#dlg-forge-watch-request[open]').waitFor();
      await dialog.getByRole('button', {name: 'Approve'}).click();
      await page.waitForFunction(() => document.querySelector('#flash')?.textContent
        === 'Forge watch request decided elsewhere; your choice changed nothing.');
      assert.equal(decisions.length, 4);

      // A request that leaves the list while shown closes the dialog and says so.
      await show([forRecipient(10, 'info-first', first)]);
      await page.locator('#dlg-forge-watch-request[open]').waitFor();
      await show([]);
      await page.waitForFunction(() => !(document.querySelector('#dlg-forge-watch-request') as HTMLDialogElement).open);
      await page.waitForFunction(() => document.querySelector('#flash')?.textContent
        === 'This forge watch request is no longer pending; the prompt was closed.');
      assert.equal(decisions.length, 4);

      // Auto-approve: the Mailbox panel says so.
      await context.route(url => url.pathname === '/api/agent-mail/messages', route => route.fulfill({
        status: 200, contentType: 'application/json',
        json: {identity: {id: 'info-first', created: first, agent: 'codex'}, received: [], sent: [],
          truncated: false, requests: [], always: []},
      }));
      const envelope = page.locator('.pane.active [data-act="compose"]');
      const note = page.locator('#dlg-mailbox .forge-watch-auto-approve');
      await envelope.click();
      await page.locator('#mailbox-body .mailbox-section, #mailbox-body h3').first().waitFor();
      assert.equal(await note.count(), 0);
      await page.keyboard.press('Escape');
      autoApprove = true;
      await page.evaluate(() => refresh());
      await envelope.click();
      await note.waitFor();
      assert.equal(await note.innerText(), 'New forge watch requests may be approved automatically according to the account policy. '
        + 'Resuming a stopped watch requires approval.');
      await page.keyboard.press('Escape');
    } finally {
      try { await browser?.close(); } finally { await fixture.close(); }
    }
  });
