// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Owner UI: observed directories are informative, not controls.
// Replaces tests/browser/test_portfolio_ui.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
//
// The Python test replaced the worktree observer inside the server process (portfolio._run_observer). The server here
// is a separate process whose observer binary is not installed, so the listing the page receives from /api/sessions is
// completed at the HTTP boundary: each observed directory gets the observer's answer the Python stub gave it, and
// a fresh opaque diff selector per listing (the server attaches those only to directories it observed itself). The
// diff route is always answered by the test, so the selector is only ever echoed back to it.
// The page-side code under test (rendering, selectors, the contextual diff panel) receives the same data.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import type {Browser, BrowserContext, Page, Route} from 'playwright-core';
import {closeContexts, freshDir, gate, gotoOk, launchBrowser, signedContext, skip, ui} from './browser-fixtures/batch2-support.ts';
import {request} from './ptyhost-wire-lib.ts';
import {TerminalMesh} from './terminal-browser-lib.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const data: any;
declare const active: any;
declare const panes: any[];
declare const store: {get(key: string): unknown};
declare const portfolioDiffs: Map<string, any>;
declare function renderList(): void;
declare function worktreeNote(value: unknown): string;
declare function portfolioHtml(value: unknown): string;
declare function openContextualDiff(cwd: string): void;
declare function isContextualDiffPane(id: string): boolean;
declare function closePane(pane: unknown): void;
declare function addPane(id: string): void;
declare function setActive(pane: unknown): void;
declare function closeSidebar(): void;
declare function refresh(): void;

const DIFF_TEXT = (text: string): boolean => (document.querySelector('.contextual-diff-panel') as HTMLElement | null)?.innerText.includes(text) ?? false;
const OBSERVER = 'gitwright-worktree-observe@4ded2e0d';

describe('portfolio ui', {skip}, () => {
  let mesh: TerminalMesh;
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  let selectors = 0;
  // A fresh mesh per test, as the Python fixture gave: persisted layout and session state never leaks into the next test.
  before(async () => { browser = await launchBrowser(); });
  after(async () => { await browser?.close(); });
  beforeEach(async () => { mesh = new TerminalMesh(); await mesh.start(); });
  afterEach(async () => {
    await closeContexts(contexts);
    await mesh.stop();
  });

  async function page(width = 1280, height = 800): Promise<Page> {
    const context = await signedContext(browser, mesh, {viewport: {width, height}});
    contexts.push(context);
    return context.newPage();
  }

  /** The observer's answer for every observed directory of the listing (the Python `observed` stub). */
  async function observing(tab: Page, worktrees: (cwd: string) => unknown[] = () => []): Promise<void> {
    await tab.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      const body = await response.json();
      const directories = body.portfolio?.mesh_sessions?.directories;
      if (Array.isArray(directories)) {
        for (const row of directories) row.diff_selector = `selector-${selectors += 1}`;
        body.portfolio.worktrees = {state: 'observed', source: OBSERVER, observed_at: body.now,
          directories: directories.map((row: {cwd: string}) => ({cwd: row.cwd, state: 'observed', source: OBSERVER,
            observed_at: body.now, worktrees: worktrees(row.cwd)}))};
      }
      await route.fulfill({response, json: body});
    });
  }

  async function newSession(name: string, cwd = mesh.home): Promise<void> {
    assert.deepEqual(await request(mesh.socketPath, {op: 'new', name, cwd, command: null}), {ok: true, name});
  }

  for (const width of [390, 1360]) {
    test(`received provenance is safe, keyboard-operable and read-only (${width})`, async () => {
      const hostile = `/public/${'long-directory-'.repeat(16)}<script>.txt`;
      const tab = await page(width, 900);
      await observing(tab, () => [{path: hostile, head: null, branch: '<img onerror=window.portfolioPwned=1>', detached: false, bare: false}]);
      await mesh.newShell('provenance-session');
      await gotoOk(tab, `${mesh.base}/`);
      await tab.waitForFunction(() => data?.portfolio?.mesh_sessions?.state === 'observed');
      if (width === 390) {
        await tab.locator('#btn-menu').click();
        await tab.waitForFunction(() => document.querySelector('#side')!.getBoundingClientRect().left >= 0);
      }
      const details = tab.locator('.portfolio-provenance');
      await details.waitFor({timeout: 3000});
      const summary = details.locator('summary');
      await summary.focus();
      await tab.keyboard.press('Enter');
      await tab.evaluate(() => renderList());
      assert.equal(await details.evaluate((e: HTMLDetailsElement) => e.open), true);
      assert.equal(await summary.evaluate(e => document.activeElement === e), true);
      // A listing that arrives while the details are open re-renders them: read the text once it holds the facts.
      await tab.waitForFunction(path => (document.querySelector('.portfolio-provenance') as HTMLElement | null)?.innerText.includes(path), hostile);
      const text = await details.innerText();
      assert.ok(text.includes(hostile));
      assert.ok(text.includes('<img onerror=window.portfolioPwned=1>'));
      assert.ok(text.includes(ui('portfolio.fact.head', {head: ui('paneActions.provenance.unknownHead')})));
      assert.ok(text.includes(ui('portfolio.observationOnly')));
      assert.equal(await details.locator('img, script, a, input, textarea').count(), 0);
      assert.equal(await tab.evaluate(() => (window as any).portfolioPwned === undefined), true);
      assert.ok(await summary.evaluate(e => e.getBoundingClientRect().height) >= 44);
      assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await details.locator('.portfolio-facts').scrollIntoViewIfNeeded();
      await tab.screenshot({path: path.join(mesh.scratch, `portfolio-provenance-${width}.png`)});
      await tab.keyboard.press('Escape');
      assert.equal(await details.evaluate((e: HTMLDetailsElement) => e.open), false);
      assert.equal(await summary.evaluate(e => document.activeElement === e), true);
      assert.equal(await tab.evaluate(() => data.mesh.some((s: any) => s.name === 'provenance-session')), true);
    });
  }

  test('malformed and partial states never become positive counts', async () => {
    await mesh.newShell('portfolio-states');
    const tab = await page();
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.portfolio?.mesh_sessions?.state === 'observed');
    const result = await tab.evaluate(malformedLabel => {
      const state = (value: unknown): string => { const node = document.createElement('div'); node.innerHTML = worktreeNote(value); return node.innerText; };
      const malformedSessions = portfolioHtml({mesh_sessions: {state: 'observed', directories: [null]}});
      return {absent: state(undefined), empty: state({state: 'observed', directories: []}),
        unavailable: state({state: 'unavailable'}), malformed: state({state: 'observed', directories: {}}),
        malformedFacts: state({state: 'observed', directories: [{cwd: '/bad', state: 'observed', worktrees: [{}]}]}),
        sessions: malformedSessions.includes(malformedLabel)};
    }, ui('portfolio.meshMalformed').split(' · ')[0]!);
    assert.deepEqual(result, {absent: ui('worktrees.notCollected'), empty: ui('worktrees.observed', {n: 0}),
      unavailable: ui('worktrees.unavailable'), malformed: ui('worktrees.malformed'),
      malformedFacts: ui('worktrees.observed', {n: 0}) + ui('worktrees.undetermined', {n: 1}), sessions: true});
  });

  for (const failure of ['503', 'invalid', 'network']) {
    test(`a failed listing (${failure}) does not reuse a cached diff selector`, async () => {
      const tab = await page();
      await observing(tab);
      await mesh.newShell('review-refresh');
      await gotoOk(tab, `${mesh.base}/`);
      await tab.waitForFunction(() => data?.portfolio?.mesh_sessions?.directories?.length === 1);
      let calls = 0;
      await tab.route('**/api/portfolio/diff/**', async route => { calls += 1; await route.fulfill({json: {state: 'clean'}}); });
      await tab.locator('[data-portfolio-diff]').click();
      await tab.waitForFunction(DIFF_TEXT, ui('diff.state.clean'));
      await tab.route('**/api/sessions*', async route => {
        if (failure === 'network') await route.abort();
        else if (failure === 'invalid') {
          await route.fulfill({json: {mesh: [], external: [], portfolio: {mesh_sessions: {state: 'observed', directories: {}}}}});
        } else await route.fulfill({status: 503, body: ''});
      });
      await tab.locator('.contextual-diff-refresh').click();
      await tab.waitForFunction(DIFF_TEXT, ui('diff.state.unavailable'), {timeout: 3000});
      assert.equal(calls, 1);
    });
  }

  test('a contextual network failure never claims a response was received', async () => {
    const tab = await page();
    await observing(tab);
    await mesh.newShell('network-diff');
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.portfolio?.mesh_sessions?.directories?.length === 1);
    await tab.route('**/api/portfolio/diff/**', route => route.abort());
    await tab.locator('[data-portfolio-diff]').click();
    await tab.waitForFunction(DIFF_TEXT, ui('diff.state.unavailable'));
    assert.equal(await tab.evaluate(() => [...portfolioDiffs.values()][0].receivedAt), null);
    await tab.locator('.contextual-diff-provenance summary').click();
    assert.ok((await tab.innerText('.contextual-diff-panel')).includes(ui('diff.notReceived')));
  });

  test('the contextual diff is available only for an observed directory and is escaped and read-only', async () => {
    const tab = await page();
    await observing(tab);
    await mesh.newShell('portfolio-ui');
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.portfolio?.mesh_sessions?.state === 'observed');
    await tab.waitForFunction(() => document.querySelector('.portfolio'));
    const text = await tab.innerText('.portfolio');
    assert.ok(text.toUpperCase().includes(ui('portfolio.title').toUpperCase()));
    assert.ok(text.includes(ui('worktrees.observed', {n: 0})));
    assert.ok(text.includes(ui('portfolio.historyNotCollected')));
    assert.equal(text.includes('portfolio-ui'), false, 'directory inventory, never an alternate session control');
    const button = tab.locator('[data-portfolio-diff]');
    await button.first().waitFor();
    assert.equal(await button.count(), 1);

    await tab.route('**/api/portfolio/diff/**', route => route.fulfill({json: {state: 'observed', files: ['<img>'], unified: '<script>window.pwned=1</script>'}}));
    await button.click();
    const panel = tab.locator('.contextual-diff-panel');
    await panel.waitFor({timeout: 3000});
    assert.ok((await panel.innerText()).includes('<script>window.pwned=1</script>'));
    assert.equal(await panel.locator('script, img, textarea, form').count(), 0);
    assert.equal(await tab.locator('.portfolio .portfolio-diff').count(), 0);
  });

  test('a clean contextual state is not presented as an unavailable diff', async () => {
    const tab = await page();
    await observing(tab);
    await mesh.newShell('portfolio-clean');
    const release = gate();
    await tab.route('**/api/portfolio/diff/**', async route => { await release.wait; await route.fulfill({json: {state: 'clean'}}); });
    await gotoOk(tab, `${mesh.base}/`);
    await tab.locator('[data-portfolio-diff]').click();
    // Polling rotates opaque selectors. The in-flight result belongs to this displayed CWD, rather than being
    // discarded by that harmless rotation.
    await tab.evaluate(() => { data.portfolio.mesh_sessions.directories[0].diff_selector = 'rotated'; renderList(); });
    release.open();
    await tab.waitForFunction(DIFF_TEXT, ui('diff.state.clean'));
    assert.ok((await tab.innerText('.contextual-diff-panel')).includes(ui('diff.state.clean')));
  });

  for (const width of [390, 1360]) {
    test(`the contextual panel keeps its issuer and safe colors without storage (${width})`, async () => {
      const home = freshDir(mesh);
      const first = path.join(home, 'first'), second = path.join(home, 'second');
      for (const directory of [first, second]) (await import('node:fs')).mkdirSync(directory);
      await newSession('diff-first', first);
      await newSession('diff-second', second);
      const tab = await page(width, 900);
      await observing(tab);
      const writes: string[] = [];
      tab.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
      await gotoOk(tab, `${mesh.base}/`);
      await tab.waitForFunction(dirs => dirs.every(cwd => data?.portfolio?.mesh_sessions?.directories?.some((row: any) => row.cwd === cwd)), [first, second]);
      await tab.evaluate(([one, two]) => {
        panes[0].show(data.mesh.find((s: any) => s.name === one).id);
        addPane(data.mesh.find((s: any) => s.name === two).id);
        setActive(panes[0]);
      }, ['diff-first', 'diff-second']);
      await tab.route('**/api/portfolio/diff/**', route => route.fulfill({json: {state: 'observed', files: ['<img>.txt'],
        unified: '--- a/<img>.txt\n+++ b/<img>.txt\n@@ -1 +1 @@\n-removed\n+<script>window.pwned=1</script>\n context'}}));
      // The genuine issuer listing, not the active terminal, selects the target.
      await tab.evaluate(cwd => openContextualDiff(cwd), first);
      const panel = tab.locator('.contextual-diff-panel');
      await panel.locator('.added').waitFor();
      assert.ok((await panel.innerText()).includes('diff-first'));
      assert.equal((await panel.innerText()).includes(first), false);
      const summary = panel.locator('.contextual-diff-provenance summary');
      assert.ok(await summary.evaluate(e => e.getBoundingClientRect().height) >= 44);
      await summary.focus();
      await tab.keyboard.press('Enter');
      assert.ok((await panel.innerText()).includes(first));
      assert.ok((await panel.innerText()).includes(ui('diff.incarnation', {created: ''}).trim()));
      await tab.keyboard.press('Escape');
      assert.equal(await panel.locator('details').evaluate((e: HTMLDetailsElement) => e.open), false);
      assert.equal(await summary.evaluate(e => document.activeElement === e), true);
      assert.ok((await panel.innerText()).includes(ui('diff.gitTimeUnknown')));
      assert.equal(await panel.locator('.file-header').count(), 2);
      assert.equal(await panel.locator('.deleted').count(), 1);
      assert.equal(await panel.locator('script, img').count(), 0);
      assert.equal(await tab.evaluate(() => (window as any).pwned === undefined), true);
      await tab.evaluate(second => {
        const pane = panes.find(p => !isContextualDiffPane(p.id));
        pane.show(data.mesh.find((s: any) => s.name === second).id);
        setActive(pane);
      }, 'diff-second');
      assert.ok((await panel.innerText()).includes('diff-first'));
      await tab.evaluate(() => setActive(panes.find(p => isContextualDiffPane(p.id))));
      // Close the drawer with its actual transition completion, not a sleep.
      await tab.evaluate(() => { document.body.classList.remove('sidebar-open'); if (typeof closeSidebar === 'function') closeSidebar(); });
      assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.ok(await panel.locator('.contextual-diff-refresh').evaluate(e => e.getBoundingClientRect().height) >= 44);
      await tab.screenshot({path: path.join(mesh.scratch, `contextual-${width}.png`)});
      const state = await tab.evaluate(() => JSON.stringify({workspace: store.get('workspace.v1'), layout: store.get('layout'), hash: location.hash}));
      assert.ok(!state.includes('context-diff:') && !state.includes('<script>') && !state.includes('diff_selector'));
      assert.equal(writes.some(url => ['/api/kill/', '/api/input', '/api/command'].some(part => url.includes(part))), false);
      await tab.reload({waitUntil: 'domcontentloaded'});
      await tab.waitForFunction(() => data?.mesh?.length >= 2);
      assert.equal(await tab.locator('.contextual-diff-panel').count(), 0);
    });
  }

  for (const change of ['closed', 'created', 'cwd', 'missing']) {
    test(`a pending contextual reply never retargets or resurrects (${change})`, async () => {
      const tab = await page(1360, 900);
      await observing(tab);
      await mesh.newShell('pending-diff');
      await gotoOk(tab, `${mesh.base}/`);
      await tab.waitForFunction(() => data?.portfolio?.mesh_sessions?.directories?.length === 1);
      const entered = gate(), release = gate();
      await tab.route('**/api/portfolio/diff/**', async (route: Route) => {
        entered.open();
        await release.wait;
        await route.fulfill({json: {state: 'observed', files: ['late.txt'], unified: '+late private snapshot'}});
      });
      await tab.locator('[data-portfolio-diff]').click();
      await Promise.race([entered.wait, new Promise((_, reject) => setTimeout(() => reject(new Error('the diff request was not sent')), 3000))]);
      // Prevent polling from overwriting the explicit adversarial identity witness.
      await tab.evaluate(kind => {
        const pane = panes.find(p => isContextualDiffPane(p.id));
        const row = data.portfolio.mesh_sessions.directories[0];
        if (kind === 'closed') closePane(pane);
        else if (kind === 'created') row.sessions[0].created += 1;
        else if (kind === 'cwd') row.cwd += '/replacement';
        else data.portfolio.mesh_sessions.directories = [];
      }, change);
      release.open();
      if (change === 'closed') {
        await tab.waitForFunction(() => portfolioDiffs.size === 0);
        assert.equal(await tab.locator('.contextual-diff-panel').count(), 0);
      } else {
        await tab.waitForFunction(DIFF_TEXT, ui('diff.state.unavailable'));
        assert.equal((await tab.innerText('.contextual-diff-panel')).includes('late private snapshot'), false);
      }
    });
  }

  test('a contextual refresh uses a fresh selector and Escape returns the bound terminal', async () => {
    const tab = await page(390, 900);
    await observing(tab);
    await mesh.newShell('refresh-diff');
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.portfolio?.mesh_sessions?.directories?.length === 1);
    await tab.evaluate(() => { panes[0].show(data.mesh.find((s: any) => s.name === 'refresh-diff').id); setActive(panes[0]); });
    const urls: string[] = [];
    await tab.route('**/api/portfolio/diff/**', async route => {
      urls.push(route.request().url());
      if (urls.length === 1) await route.fulfill({status: 404, body: ''});
      else await route.fulfill({json: {state: 'over-limit'}});
    });
    await tab.evaluate(() => openContextualDiff(data.portfolio.mesh_sessions.directories[0].cwd));
    await tab.waitForFunction(DIFF_TEXT, ui('diff.state.unavailable'));
    await tab.locator('.contextual-diff-refresh').click();
    await tab.waitForFunction(DIFF_TEXT, ui('diff.state.overLimit'));
    assert.ok(urls.length === 2 && urls[0] !== urls[1]);
    await tab.locator('.contextual-diff-refresh').focus();
    await tab.keyboard.press('Escape');
    await tab.waitForFunction(() => active?.conn?.name === 'refresh-diff');
    assert.equal(await tab.evaluate(() => portfolioDiffs.size), 0);
  });
});
