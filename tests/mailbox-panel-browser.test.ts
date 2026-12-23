// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The envelope button of a terminal pane opens that session's mailbox: the messages it received
// and sent with their text (shown inert), the approval requests that concern it with the three
// existing choices, and its permanent permissions with a revoke button. The long-message dialog
// moved to the pane's "More" menu. Run in headless Chromium on a throwaway server, PTY host and
// fake agents; each session is the test's own.
// Needs a Chromium: MESH_CHROMIUM=<path>; skipped without it (MESH_REQUIRE_BROWSER=1 makes the
// absence a failure).
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import {chromium, type Browser, type BrowserContext, type Page} from 'playwright-core';
import {AgentMesh, type Agent} from './helpers/agent-mail-mesh.ts';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
// app.js script-scope functions, used inside page functions (the page's policy refuses string eval).
declare function refresh(): Promise<void>;
declare const panes: {id: string}[];
declare const restoringWorkspace: boolean;
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: {id?: string; conn?:{terminal?: object}} | null;
declare const data: {mesh: {id: string; known_agent?: string}[]; client_capabilities?: unknown};

const HOSTILE = [
  '<img src=x onerror="window.__pwn=1">', '<script>window.__pwn=1</script>',
  '<a href="javascript:window.__pwn=1">click me</a> https://example.invalid/phish',
  '‮evil‬ ' + 'A'.repeat(3000), 'last line',
].join('\n');
const HOSTILE_SHOWN = HOSTILE.replace('‮', '<U+202E>').replace('‬', '<U+202C>');
const ROUTE = '/api/agent-mail/messages';

let lab: AgentMesh;
let browser: Browser;
let beta: Agent;
const contexts: BrowserContext[] = [];

before(async () => {
  // A skipped describe does not skip this file-level hook: start nothing without a Chromium.
  if (skip) return;
  lab = await AgentMesh.start('mbxui-', ['alpha', 'beta', 'gamma']);
  beta = lab.agents.beta!;
  await lab.send(lab.agents.alpha!, beta, HOSTILE);
  await lab.send(lab.agents.gamma!, beta, 'task for beta', 'task');
  await lab.send(beta, lab.agents.alpha!, 'beta answers alpha');
  for (const request of (await lab.consent()).requests) {
    assert.equal((await lab.decide(request.id, 'yes')).status, 200);
  }
  browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
});
after(async () => {
  for (const context of contexts) await context.close().catch(() => undefined);
  await browser?.close();
  await lab?.stop();
});

async function signedIn(locale: string, width = 1400, height = 900,
  setup?: (page: Page) => Promise<void>): Promise<{page: Page; errors: string[]; calls: () => number}> {
  const context = await browser.newContext({locale, viewport: {width, height}});
  contexts.push(context);
  const page = await context.newPage();
  const errors: string[] = [];
  let calls = 0;
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => { if (new URL(request.url()).pathname === ROUTE) calls += 1; });
  await setup?.(page);
  await page.goto(`${lab.mesh.base}/login?token=${encodeURIComponent(lab.mesh.token())}`);
  await page.goto('about:blank');
  await page.goto(`${lab.mesh.base}/#beta`);
  await page.waitForFunction(() => panes.some(pane => pane.id === 'beta') && !restoringWorkspace, undefined, {timeout: READY_TIMEOUT_MS});
  await envelope(page).waitFor({state: 'visible', timeout: READY_TIMEOUT_MS});
  return {page, errors, calls: () => calls};
}

const envelope = (page: Page) => page.locator('.pane.active [data-act="compose"]');
const dialog = (page: Page) => page.locator('#dlg-mailbox');

async function noHorizontalOverflow(page: Page): Promise<void> {
  const fits = await page.evaluate(() => {
    const box = document.querySelector('#dlg-mailbox') as HTMLElement;
    const texts = [...box.querySelectorAll<HTMLElement>('.mailbox-text, .mailbox-meta, .mailbox-request p')];
    return {document: document.documentElement.scrollWidth <= innerWidth, dialog: box.scrollWidth <= box.clientWidth,
      texts: texts.every(node => node.scrollWidth <= node.clientWidth),
      inside: box.getBoundingClientRect().left >= 0 && box.getBoundingClientRect().right <= innerWidth};
  });
  assert.deepEqual(fits, {document: true, dialog: true, texts: true, inside: true});
}

// Every approval row, its action row and each of their buttons sits inside the dialog and inside
// its own parent, whatever the width, and nothing in them is wider than its own box.
async function requestRowsFit(page: Page): Promise<number> {
  const result = await page.evaluate(() => {
    const box = document.querySelector('#dlg-mailbox') as HTMLElement;
    const inside = (child: Element, parent: Element): boolean => {
      const a = child.getBoundingClientRect(), b = parent.getBoundingClientRect();
      return a.left >= b.left - 0.5 && a.right <= b.right + 0.5;
    };
    const rows = [...box.querySelectorAll<HTMLElement>('.mailbox-request')];
    const problems: string[] = [];
    for (const row of rows) {
      if (!inside(row, box) || row.scrollWidth > row.clientWidth) problems.push('row');
      const actions = row.querySelector<HTMLElement>('.mailbox-actions')!;
      if (!inside(actions, row) || actions.scrollWidth > actions.clientWidth) problems.push('actions');
      for (const button of actions.querySelectorAll<HTMLElement>('.btn')) {
        if (!inside(button, actions) || button.scrollWidth > button.clientWidth) problems.push(`button ${button.textContent}`);
      }
    }
    return {rows: rows.length, problems, page: document.documentElement.scrollWidth <= innerWidth};
  });
  assert.deepEqual(result.problems, []);
  assert.equal(result.page, true);
  return result.rows;
}

/** A fresh approval request for beta from alpha, dismissed on the page's own prompt ("Later"). */
async function pendingRequest(page: Page, text: string): Promise<string> {
  const id = await lab.send(lab.agents.alpha!, beta, text);
  await page.evaluate(() => refresh());
  const request = (await lab.consent()).requests.find(item => item.message_id === id);
  assert.ok(request, 'sending created an approval request');
  if ((page.viewportSize()?.width ?? Infinity) <= 760) {
    await page.locator('#btn-menu').click();
    await page.locator('[data-session-filter="decisions"]').click();
    await page.locator(`[data-mobile-decision="mail"][data-request-id="${request.id}"]`).click();
  }
  await page.locator('#dlg-agent-mail-consent[open]').waitFor();
  await page.locator('#dlg-agent-mail-consent button[value="later"]').click();
  if ((page.viewportSize()?.width ?? Infinity) <= 760) await page.locator('#btn-menu').click();
  return request.id;
}

describe('the pane mailbox', {skip}, () => {
  test('the accepted listing selects eight offers and an independent extension without granting mail authority', async () => {
    let selected = 'claude';
    let metadata: 'declared' | 'off' | 'absent' | 'malformed' = 'declared';
    let served = 0;
    let snapshot: {selected: string; metadata: typeof metadata; catalogue: string} | undefined;
    const expected = new Map([['claude', true], ['codex', true], ['opencode', false], ['agy', false],
      ['copilot', false], ['gemini', false], ['pi', true], ['vibe', false]]);
    const fake = {name: 'fixture-cli', activity: {idle_support: 'unavailable'},
      terminal: {newline: 'ordinary', scroll_recovery: null}, mailbox: {owner_panel: true}};
    const {page, errors, calls} = await signedIn('en-US', 1400, 900, async page => {
      await page.route(/\/api\/sessions(?:\?.*)?$/, async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const selectedForReply = selected, metadataForReply = metadata;
        const response = await route.fetch();
        const body = await response.json();
        assert.equal(body.client_capabilities.clients.length, 8);
        for (const client of body.client_capabilities.clients) {
          assert.deepEqual(client.mailbox, {owner_panel: expected.get(client.name)}, client.name);
        }
        body.mesh = body.mesh.map((row: {id: string}) => row.id === 'beta' ? {...row, known_agent: selectedForReply} : row);
        if (metadataForReply === 'absent') delete body.client_capabilities;
        else if (metadataForReply === 'malformed') body.client_capabilities = {version: 1, clients: [{...fake, mailbox: null}]};
        else body.client_capabilities.clients.push({...fake, mailbox: {owner_panel: metadataForReply !== 'off'}});
        snapshot = {selected: selectedForReply, metadata: metadataForReply,
          catalogue: JSON.stringify(body.client_capabilities ?? null)};
        served++;
        await route.fulfill({response, json: body});
      });
      await page.route('**/api/config', async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.client_capabilities.clients.push(fake);
        await route.fulfill({response, json: body});
      });
    });
    const apply = async () => {
      const previous = served;
      await page.evaluate(() => refresh());
      assert.ok(served > previous, 'refresh must pass through the real GET fixture, including query parameters');
      assert.ok(snapshot);
      assert.equal(snapshot.selected, selected);
      assert.equal(snapshot.metadata, metadata);
      await page.waitForFunction(snapshot => data.mesh.some(row => row.id === 'beta' && row.known_agent === snapshot.selected)
        && JSON.stringify(data.client_capabilities ?? null) === snapshot.catalogue, snapshot);
    };
    const before = calls();
    for (const [agent, offer] of [...expected, ['fixture-cli', true], ['unknown-cli', false]] as [string, boolean][]) {
      selected = agent;
      await apply();
      assert.equal(await envelope(page).isVisible(), offer, agent);
    }
    selected = 'fixture-cli';
    for (const next of ['off', 'absent', 'malformed', 'declared'] as const) {
      metadata = next;
      await apply();
      assert.equal(await envelope(page).isVisible(), next === 'declared', next);
    }
    metadata = 'absent';
    await apply();
    const configuration = page.waitForResponse(response => new URL(response.url()).pathname === '/api/config');
    await page.locator('#btn-new').click();
    assert.equal((await configuration).status(), 200);
    await page.locator('#form-new').waitFor({state: 'visible'});
    assert.equal(await envelope(page).isVisible(), false, 'configuration cannot grant a live mailbox offer');
    assert.equal(calls(), before, 'presentation selection never requests mail or resumes a CLI');
    assert.deepEqual(errors, []);
  });

  test('the envelope lists received and sent messages with their text, inert, and loads once', async () => {
    const {page, errors, calls} = await signedIn('en-US');
    assert.equal(await envelope(page).getAttribute('aria-label'), "Open the mailbox of this session");
    assert.equal(await envelope(page).getAttribute('title'), 'Mailbox: messages between agents for this session');
    await envelope(page).click();
    await dialog(page).locator('.mailbox-message').first().waitFor();
    assert.equal(await page.locator('#dlg-compose').evaluate((node: HTMLDialogElement) => node.open), false);
    assert.match(await page.locator('#mailbox-session').innerText(), /Session “beta” \(claude\)/);

    const received = dialog(page).locator('.mailbox-message.incoming');
    assert.equal(await received.count(), 2);
    const incoming = await received.evaluateAll(rows => rows.map(row => ({meta: row.querySelector('.mailbox-meta')!.textContent,
      text: row.querySelector('.mailbox-text')!.textContent})));
    assert.deepEqual(incoming.map(row => row.text), ['task for beta', HOSTILE_SHOWN], 'newest first, exact text');
    assert.match(incoming[0]!.meta!, /^From another agent: “gamma” \(claude\) · task · /);
    assert.match(incoming[1]!.meta!, /^From another agent: “alpha” \(claude\) · message · /);
    const outgoing = await dialog(page).locator('.mailbox-message.outgoing').evaluateAll(rows =>
      rows.map(row => [row.querySelector('.mailbox-meta')!.textContent, row.querySelector('.mailbox-text')!.textContent]));
    assert.equal(outgoing.length, 1);
    assert.match(outgoing[0]![0]!, /^To “alpha” \(claude\) · message · /);
    assert.equal(outgoing[0]![1], 'beta answers alpha');

    // Hostile text became text only: no element, no link, no script ran.
    assert.equal(await page.locator('#mailbox-body').evaluate(body => body.querySelectorAll('a, img, script, iframe, [onerror]').length), 0);
    assert.equal(await page.evaluate(() => (window as unknown as {__pwn?: number}).__pwn), undefined);
    await noHorizontalOverflow(page);

    // Opening loaded once; a snapshot without a change in the requests loads nothing more.
    await page.evaluate(() => refresh());
    await page.evaluate(() => refresh());
    await page.waitForTimeout(500);
    assert.equal(calls(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await dialog(page).evaluate((node: HTMLDialogElement) => node.open), false);
    assert.deepEqual(errors, []);
  });

  test('an approval request lights the badge, shows in the open panel and is decided there', async () => {
    const {page, errors} = await signedIn('en-US');
    const [hostile, task] = (await lab.inbox(beta));
    for (const id of [hostile!, task!]) {
      assert.equal((await lab.readAs(beta, id)).status, 200, 'consume the fixture grant');
      assert.equal((await lab.readAs(beta, id)).status, 202, 'a deliberate reread needs fresh consent');
    }
    await page.evaluate(() => refresh());
    // The page also asks on its own, one request after the other; "Later" decides nothing.
    for (let asked = 0; asked < 2; asked += 1) {
      await page.locator('#dlg-agent-mail-consent[open]').waitFor();
      await page.locator('#dlg-agent-mail-consent button[value="later"]').click();
    }
    const badge = envelope(page).locator('.mail-badge');
    await badge.waitFor({state: 'visible'});
    assert.equal(await badge.locator('.mail-badge-count').textContent(), '2');
    assert.equal(await badge.locator('.sr-only').textContent(), 'Approval requests waiting: 2');
    assert.equal(await envelope(page).evaluate(node => (node as HTMLElement).getBoundingClientRect().width), 44);

    await envelope(page).click();
    const requests = dialog(page).locator('.mailbox-request');
    await requests.first().waitFor();
    assert.equal(await requests.count(), 2);
    assert.deepEqual(await requests.first().locator('button').allInnerTexts(), ['Refuse', 'Read this time', 'Always for this exact session']);
    assert.match(await requests.first().locator('p').innerText(),
      /^Message from “(alpha|gamma)” \(claude\) to “beta”, awaiting approval since /);

    // Read this time: the agent's own read now succeeds once, and the list reloads.
    const taskRequest = requests.filter({hasText: '“gamma”'});
    await taskRequest.getByRole('button', {name: 'Read this time'}).click();
    await page.waitForFunction(() => document.querySelectorAll('#dlg-mailbox .mailbox-request').length === 1);
    assert.equal((await lab.readAs(beta, task!)).status, 200);
    assert.equal((await lab.readAs(beta, task!)).status, 202);

    // A request that arrives while the panel is open appears without reopening it.
    await page.evaluate(() => refresh());
    await page.waitForFunction(() => document.querySelectorAll('#dlg-mailbox .mailbox-request').length === 2);

    // Refuse drops the hostile message.
    await dialog(page).locator('.mailbox-request').filter({hasText: '“alpha”'}).getByRole('button', {name: 'Refuse'}).click();
    await page.waitForFunction(() => document.querySelectorAll('#dlg-mailbox .mailbox-message.incoming').length === 1);
    assert.deepEqual(await lab.inbox(beta), [task]);
    assert.equal(await dialog(page).locator('.mailbox-request').count(), 1);

    // Always for this exact session: a permission appears, and revoking removes it.
    await dialog(page).locator('.mailbox-request').getByRole('button', {name: 'Always for this exact session'}).click();
    await dialog(page).locator('.mailbox-policy').waitFor();
    assert.match(await dialog(page).locator('.mailbox-policy span').innerText(), /^This session may read messages from “gamma” \(claude\)\.$/);
    assert.equal((await lab.consent()).always.length, 1);
    await dialog(page).getByRole('button', {name: 'Revoke'}).click();
    await page.waitForFunction(() => document.querySelectorAll('#dlg-mailbox .mailbox-policy').length === 0);
    assert.equal((await lab.consent()).always.length, 0);
    const pending = (await lab.consent()).requests.find(request => request.message_id === task);
    assert.ok(pending, 'revocation holds the task until new approval');
    assert.equal((await lab.decide(pending.id, 'yes')).status, 200);
    await page.keyboard.press('Escape');
    await page.evaluate(() => refresh());
    await badge.waitFor({state: 'hidden'});
    assert.deepEqual(errors, []);
  });

  test('the long-message dialog opens from the More menu', async () => {
    const {page} = await signedIn('en-US');
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1);
    await page.locator('.pane.active [data-act="more"]').click();
    await page.getByRole('menuitem', {name: 'Write in the terminal…'}).click();
    await page.locator('#dlg-compose').waitFor({state: 'visible'});
    await page.locator('#compose-text').fill('a long message\nover two lines');
    assert.equal(await page.locator('#dlg-mailbox').evaluate((node: HTMLDialogElement) => node.open), false);
    await page.keyboard.press('Escape');
  });

  test('a plain shell session has no envelope button, but keeps the long message in the More menu', async () => {
    await fetch(`${lab.mesh.base}/api/new`, {method: 'POST', headers: {Authorization: `Bearer ${lab.mesh.token()}`,
      Origin: lab.mesh.base, 'Content-Type': 'application/json'}, body: JSON.stringify({preset: 'shell', cwd: lab.mesh.home, name: 'plainsh'})});
    const {page} = await signedIn('en-US');
    await page.goto('about:blank');
    await page.goto(`${lab.mesh.base}/#plainsh`);
    await page.waitForFunction(() => panes.some(pane => pane.id === 'plainsh'));
    await page.waitForFunction(() => active?.id === 'plainsh' && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1);
    assert.equal(await envelope(page).isHidden(), true);
    assert.equal(await page.locator('#dlg-mailbox').evaluate((node: HTMLDialogElement) => node.open), false);
    await page.locator('.pane.active [data-act="more"]').click();
    await page.getByRole('menuitem', {name: 'Write in the terminal…'}).click();
    await page.locator('#dlg-compose').waitFor({state: 'visible'});
    await page.keyboard.press('Escape');
    // The agent session of the same page still has its button.
    await page.goto('about:blank');
    await page.goto(`${lab.mesh.base}/#beta`);
    await page.waitForFunction(() => active?.id === 'beta');
    await envelope(page).waitFor({state: 'visible'});
  });

  test('a French browser gets the button, the panel and the menu entry in French', async () => {
    const {page} = await signedIn('fr-FR');
    assert.equal(await envelope(page).getAttribute('aria-label'), 'Ouvrir la messagerie de cette session');
    await envelope(page).click();
    await dialog(page).locator('.mailbox-message').first().waitFor();
    assert.equal(await dialog(page).locator('h2').innerText(), 'Messagerie');
    assert.match(await dialog(page).locator('.mailbox-message.incoming .mailbox-meta').first().innerText(), /^D’un autre agent : « gamma »/);
    assert.equal(await dialog(page).getByText('Reçus', {exact: true}).count(), 1);
    await page.keyboard.press('Escape');
    await page.locator('.pane.active [data-act="more"]').click();
    assert.equal(await page.getByRole('menuitem', {name: 'Écrire dans le terminal…'}).count(), 1);
  });

  test('at phone width the button is reachable, the panel fits and the keys bar keeps its pen', async () => {
    const {page} = await signedIn('en-US', 390, 800);
    // The pane opens before the first listing; only a listing says the session is a messaging agent.
    await envelope(page).waitFor({state: 'visible'});
    const box = await envelope(page).boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the header fits');
    await envelope(page).click();
    await dialog(page).locator('.mailbox-message').first().waitFor();
    await noHorizontalOverflow(page);
    const height = await dialog(page).evaluate(node => node.getBoundingClientRect().height);
    assert.ok(height <= 800, String(height));
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('[data-k="compose"]').count(), 1, 'the pen key of the keys bar stays');
  });

  for (const [locale, width, label] of [['en-US', 320, 'Always for this exact session'], ['en-US', 390, 'Always for this exact session'],
    ['fr-FR', 320, 'Toujours pour cette session exacte'], ['fr-FR', 390, 'Toujours pour cette session exacte']] as const) {
    test(`an approval request fits at ${width}px in ${locale}: the buttons wrap instead of overflowing`, async () => {
      const {page, errors} = await signedIn(locale, width, 800);
      const requestId = await pendingRequest(page, `fit ${locale} ${width}`);
      await envelope(page).click();
      await dialog(page).locator('.mailbox-request').first().waitFor();
      assert.ok(await dialog(page).getByRole('button', {name: label}).count() >= 1, label);
      assert.equal(await requestRowsFit(page), 1);
      await noHorizontalOverflow(page);
      assert.deepEqual(errors, []);
      await lab.decide(requestId, 'no');
    });
  }

  for (const [locale, expected] of [['en-US', 'This request was already decided elsewhere; the list was refreshed.'],
    ['fr-FR', 'Cette demande a déjà été tranchée ailleurs ; la liste a été actualisée.']] as const) {
    test(`a request decided elsewhere says so neutrally in ${locale} and the list is refreshed`, async () => {
      const {page} = await signedIn(locale);
      const requestId = await pendingRequest(page, `stale ${locale}`);
      await envelope(page).click();
      const rows = dialog(page).locator('.mailbox-request');
      await rows.first().waitFor();
      // The decision is taken elsewhere just before the click reaches the server: a real 404.
      let status = 0;
      await page.route(`**/api/agent-mail/consent/${requestId}/decision`, async route => {
        await lab.decide(requestId, 'no');
        const response = await route.fetch();
        status = response.status();
        await route.fulfill({response});
      });
      await rows.first().locator('button').nth(1).click();
      const notice = dialog(page).locator('#mailbox-body > p[role="status"]').first();
      await notice.waitFor();
      assert.equal(status, 404);
      assert.equal(await notice.innerText(), expected);
      assert.doesNotMatch(await notice.innerText(), /could not be saved|n’a pas pu/);
      assert.equal(await rows.count(), 0, 'the list was refreshed');
    });
  }

  test('a failing decision still says it could not be saved', async () => {
    const {page} = await signedIn('en-US');
    const requestId = await pendingRequest(page, 'failing decision');
    await envelope(page).click();
    const rows = dialog(page).locator('.mailbox-request');
    await rows.first().waitFor();
    await page.route(`**/api/agent-mail/consent/${requestId}/decision`, route => route.fulfill({status: 500, body: 'no'}));
    await rows.first().locator('button').nth(1).click();
    await dialog(page).getByText('The decision could not be saved; the list was reloaded.').waitFor();
    await page.unroute(`**/api/agent-mail/consent/${requestId}/decision`);
    await lab.decide(requestId, 'no');
  });

  /** Send beta a fresh message and find its approval, without calling any recipient tool. */
  async function awaitingApproval(text: string): Promise<{messageId: string; requestId: string}> {
    const messageId = await lab.send(lab.agents.alpha!, beta, text);
    const request = (await lab.consent()).requests.find(item => item.message_id === messageId);
    assert.ok(request, 'sending created an approval request');
    return {messageId, requestId: request.id};
  }
  const prompt = (page: Page) => page.locator('#dlg-agent-mail-consent');
  /** Click an answer of the open prompt and wait for the decision request it sends for `requestId`. */
  async function answer(page: Page, value: string, requestId: string): Promise<number> {
    const decided = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === `/api/agent-mail/consent/${requestId}/decision`, {timeout: 10_000});
    await prompt(page).locator(`button[value="${value}"]`).click();
    return (await decided).status();
  }
  type AXNode = {nodeId: string; ignored: boolean; role?: {value: string}; name?: {value: string}; childIds?: string[]};
  /** The text of every status region the browser's accessibility tree exposes, as a screen reader
   * gets it: an element made inert by a modal dialog is ignored there, whatever its textContent. */
  async function exposedStatus(page: Page): Promise<string[]> {
    const cdp = await page.context().newCDPSession(page);
    try {
      const {nodes} = await cdp.send('Accessibility.getFullAXTree') as {nodes: AXNode[]};
      const byId = new Map(nodes.map(node => [node.nodeId, node]));
      const text = (node: AXNode): string => node.ignored ? ''
        : node.role?.value === 'StaticText' ? node.name?.value ?? ''
          : (node.childIds ?? []).map(id => byId.get(id)).filter(child => child !== undefined).map(text).join('');
      return nodes.filter(node => !node.ignored && node.role?.value === 'status').map(text).filter(Boolean);
    } finally { await cdp.detach(); }
  }
  /** The accessible description of the open dialog: what a screen reader reads with its name when
   * the dialog opens, unlike a live region that appears together with its text. */
  async function dialogDescription(page: Page): Promise<string> {
    const cdp = await page.context().newCDPSession(page);
    try {
      const {nodes} = await cdp.send('Accessibility.getFullAXTree') as
        {nodes: (AXNode & {description?: {value: string}})[]};
      const dialog = nodes.find(node => !node.ignored && node.role?.value === 'dialog');
      return dialog?.description?.value ?? '';
    } finally { await cdp.detach(); }
  }

  test('sending opens the approval prompt without a recipient read, and one answer closes both', async () => {
    for (const pending of (await lab.consent()).requests) await lab.decide(pending.id, 'no');
    const first = await signedIn('en-US');
    const second = await signedIn('en-US');
    const {messageId, requestId} = await awaitingApproval('seen by two viewers');
    for (const {page} of [first, second]) {
      await prompt(page).locator('button[value="yes"]').waitFor();
    }
    assert.equal(await answer(first.page, 'yes', requestId), 200);
    await second.page.evaluate(() => refresh());
    await prompt(second.page).waitFor({state: 'hidden'});
    await second.page.locator('#flash').getByText('Message request decided elsewhere; the prompt was closed.').waitFor();
    assert.ok((await exposedStatus(second.page)).includes('Message request decided elsewhere; the prompt was closed.'),
      'with no other request, the page notice is exposed');
    assert.equal((await lab.readAs(beta, messageId)).status, 200, 'the first answer was kept');
    assert.deepEqual([...first.errors, ...second.errors], []);
  });

  test('with two requests pending, the next prompt after one decided elsewhere takes the answer', async () => {
    for (const pending of (await lab.consent()).requests) await lab.decide(pending.id, 'no');
    const first = await signedIn('en-US');
    const second = await signedIn('en-US');
    const r1 = await awaitingApproval('first of two');
    const r2 = await awaitingApproval('second of two');
    for (const {page} of [first, second]) {
      await page.evaluate(() => refresh());
      await prompt(page).locator('button[value="yes"]').waitFor();
    }
    assert.equal(await answer(first.page, 'yes', r1.requestId), 200);
    // The second window still shows r1; this refresh lists only r2.
    await second.page.evaluate(() => refresh());
    const said = 'The previous message request was decided elsewhere; its prompt was closed.';
    await prompt(second.page).locator('#agent-mail-consent-status').getByText(said).waitFor();
    // r2's prompt makes #flash inert; the dialog's own status line is what a screen reader gets.
    assert.ok((await exposedStatus(second.page)).includes(said), 'the withdrawal is exposed with r2 open');
    assert.ok((await dialogDescription(second.page)).includes(said), 'the dialog description carries the notice');
    assert.equal(await answer(second.page, 'no', r2.requestId), 200, 'the refusal of r2 was sent');
    assert.ok(!(await lab.consent()).requests.some(item => item.id === r2.requestId), 'r2 is no longer pending');
    assert.ok(!(await lab.inbox(beta)).includes(r2.messageId), 'the refused message was dropped');
    assert.deepEqual([...first.errors, ...second.errors], []);
  });

  test('an approval answered just after another window did says it changed nothing', async () => {
    const {page, errors} = await signedIn('en-US');
    const {messageId, requestId} = await awaitingApproval('answered twice');
    await page.evaluate(() => refresh());
    await prompt(page).locator('button[value="no"]').waitFor();
    // Another window grants it just before this refusal reaches the server: a real 404.
    let status = 0;
    await page.route(`**/api/agent-mail/consent/${requestId}/decision`, async route => {
      await lab.decide(requestId, 'yes');
      const response = await route.fetch();
      status = response.status();
      await route.fulfill({response});
    });
    await prompt(page).locator('button[value="no"]').click();
    await page.locator('#flash').getByText('Message request decided elsewhere; your choice changed nothing.').waitFor();
    assert.equal(status, 404);
    assert.ok((await lab.inbox(beta)).includes(messageId), 'the late refusal dropped nothing');
    assert.deepEqual(errors, []);
  });
  test('a message can open an exact active Mesh session without interpreting its markup', async () => {
    const {page, errors} = await signedIn('en-US');
    const text = 'See gamma or mesh://gamma. Unknown qa-mail-missing mesh://qa-mail-missing. <b>literal</b>';
    const id = await lab.send(lab.agents.gamma!, beta, text);
    const request = (await lab.consent()).requests.find(item => item.message_id === id);
    if (request) assert.equal((await lab.decide(request.id,'yes')).status,200);
    await page.evaluate(() => refresh());
    await envelope(page).click();
    const message = dialog(page).locator('.mailbox-text',{hasText:'See gamma or mesh://gamma.'});
    await message.waitFor();
    assert.deepEqual(await message.locator('.mesh-session-link').allTextContents(),['gamma','mesh://gamma','mesh://qa-mail-missing']);
    assert.equal(await message.locator('b').count(),0);
    await message.getByRole('button',{name:'mesh://qa-mail-missing',exact:true}).click();
    const status=dialog(page).locator('.mesh-session-link-error[role=alert]');
    await status.waitFor();
    assert.match(await status.innerText(),/unavailable or no longer active/);
    assert.equal(await dialog(page).isVisible(),true);
    // The existing control retains its incarnation after an observed replacement.
    await page.route('**/api/sessions*',async route=>{
      const response=await route.fetch(); const body=await response.json();
      body.mesh=body.mesh.map((row:{id:string;created:number})=>row.id==='gamma'?{...row,created:row.created+60}:row);
      await route.fulfill({response,json:body});
    });
    await page.evaluate(()=>refresh());
    await message.getByRole('button',{name:'mesh://gamma',exact:true}).click();
    assert.match(await status.innerText(),/Mesh session gamma is unavailable/);
    assert.equal(await dialog(page).isVisible(),true);
    await page.unroute('**/api/sessions*');
    await page.evaluate(()=>refresh());
    await message.getByRole('button',{name:'mesh://gamma',exact:true}).click();
    await page.waitForFunction(() => active?.id === 'gamma');
    assert.equal(await dialog(page).isVisible(),false);
    assert.deepEqual(errors,[]);
  });

});
