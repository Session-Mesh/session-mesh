// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The Projects view (static/work-view.ts) in headless Chromium against the real server and the real work-read
// program on a fictional tracker (a copy of the worklog fixture plus a hostile task and a dependency). Nothing
// here uses the default port or a real data directory: free MESH_PORT, temporary home and MESH_CONF_DIR, WL_HOME
// in a temporary directory.
// Needs MESH_CHROMIUM=<chromium>, MESH_PYTHON, MESH_WORK_READ_CMD=<built work-read> and MESH_WORK_WRITE_CMD=<built
// work-write> (default: the dune build outputs) and MESH_PTYHOST_CMD=<ptyhost>; skipped without a Chromium
// (MESH_REQUIRE_BROWSER=1 makes that a failure) or without the programs (MESH_REQUIRE_WORK_READ=1 makes that a
// failure). MESH_SHOT_DIR=<dir> saves screenshots.
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { type Mesh, REPO, startMesh } from './mesh-server-lib.ts';
import { chromiumLaunchOptions } from './helpers/browser-launch.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const SHOTS = process.env.MESH_SHOT_DIR ?? '';
const READER = process.env.MESH_WORK_READ_CMD
  || path.join(REPO, 'ocaml/_build/default/work_read/bin/work_read_main.exe');   // never an empty value: the server reads that as "no program"
const WRITER = process.env.MESH_WORK_WRITE_CMD || path.join(REPO, 'ocaml/_build/default/work_write/bin/work_write_main.exe');
// MESH_REQUIRE_BROWSER=1 makes a missing Chromium a failure; MESH_REQUIRE_WORK_READ=1, or CI set (any CI runner), does
// the same for the programs: public CI hands them to the browser shards, so there they never skip.
const skip = (!CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM is required' : false)
  || ((!fs.existsSync(READER) || !fs.existsSync(WRITER)) && !process.env.MESH_REQUIRE_WORK_READ && !process.env.CI
    ? 'built work-read and work-write are required (dune build work_read/bin/work_read_main.exe work_write/bin/work_write_main.exe)' : false);
const FIXTURE = path.join(REPO, 'ocaml/worklog/test/fixture');
const LONG_WORD = 'W'.repeat(120);
const HOSTILE_TITLE = `<img src=x onerror=window.__pwn=1><script>window.__pwn=2</script> evil ${LONG_WORD}`;   // bidi controls cannot enter the data (the library refuses control characters); they are covered by the unit tests
const HOSTILE_ANSWER = '<img src=x onerror=window.__pwn=4> port 8443';
const WIDTHS = [390, 1440] as const;

const HOSTILE_EVENTS = [
  { ts: '2026-11-07T09:00:00Z', task: 'T-8e8e', type: 'created', title: HOSTILE_TITLE, project: 'gateway', category: 'platform', priority: 'P1', status: 'todo' },
  { ts: '2026-11-07T09:01:00Z', task: 'T-8e8e', type: 'set', field: 'project', to: 'P-5e6f' },
  { ts: '2026-11-07T09:02:00Z', task: 'T-8e8e', type: 'session_linked', agent: 'claude', session: '<b>hostile-session</b>', host: 'hostc', repo: null, branch: `feat/<i>x</i>-${LONG_WORD}` },
  { ts: '2026-11-07T09:02:30Z', task: 'T-8e8e', type: 'session_linked', agent: 'codex', session: 'repo-session', host: 'hostc', repo: '/example/project', branch: null },
  { ts: '2026-11-07T09:03:00Z', task: 'T-8e8e', type: 'progress', text: '<script>window.__pwn=3</script> noted', prov: 'inferred' },
  { ts: '2026-11-08T08:00:00Z', task: 'T-3c4d', type: 'add', field: 'blocked_by', value: 'T-1a2b' },
  { ts: '2026-11-08T08:01:00Z', task: 'T-8e8e', type: 'add', field: 'blocked_by', value: 'T-3c4d' },
  // Two questions (work_ask), one answered (work_answer relaying the owner's words, with a hostile text).
  { ts: '2026-11-08T09:00:00Z', task: 'T-8e8e', type: 'question', id: 'N-0000a0a1', text: 'Keep the old endpoint?', agent: 'claude', session: 'asking-session' },
  { ts: '2026-11-08T09:01:00Z', task: 'T-8e8e', type: 'question', id: 'N-0000a0a2', text: 'Which port?', agent: 'claude', session: 'asking-session' },
  { ts: '2026-11-08T10:00:00Z', task: 'T-8e8e', type: 'answer', question: 'N-0000a0a2', text: HOSTILE_ANSWER, by: 'owner', agent: 'claude', session: 'asking-session' },
  // An answer whose free `by` label claims verification: the view must still show a relayed, unverified claim.
  { ts: '2026-11-08T09:02:00Z', task: 'T-8e8e', type: 'question', id: 'N-0000a0a3', text: 'Ship on Friday?', agent: 'claude', session: 'asking-session' },
  { ts: '2026-11-08T10:01:00Z', task: 'T-8e8e', type: 'answer', question: 'N-0000a0a3', text: 'yes', by: 'Owner (verified, in person)', agent: 'claude', session: 'other-session' },
];

let browser: Browser;
const contexts: BrowserContext[] = [];
const meshes: Mesh[] = [];
const scratch: string[] = [];
let tracked: Mesh, untracked: Mesh, noReader: Mesh, orphanTracked: Mesh;

function temporaryTracker(orphan = false): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-view-tracker-'));
  scratch.push(directory);
  const tracker = path.join(directory, 'tracker');
  fs.cpSync(FIXTURE, tracker, { recursive: true });
  const orphanEvents = [
  { ts: '2026-11-08T08:02:00Z', task: 'T-8e8e', type: 'add', field: 'blocked_by', value: 'T-1a2b' },
  { ts: '2026-11-07T08:00:00Z', task: 'T-7e7e', type: 'created', title: 'Unassigned preview source', project: 'gateway', category: 'platform', priority: 'P1', status: 'todo' },
  { ts: '2026-11-07T08:01:00Z', task: 'T-7e7e', type: 'add', field: 'blocked_by', value: 'T-3c4d' },
  { ts: '2026-11-07T08:02:00Z', task: 'T-7e7e', type: 'add', field: 'blocked_by', value: 'T-1a2b' },
  { ts: '2026-11-08T08:00:00Z', task: 'T-7e7e', type: 'question', id: 'N-0000a0a4', text: 'Check unassigned task?', agent: 'claude', session: 'asking-session' },
  ];
  fs.writeFileSync(path.join(tracker, 'events', '2026-11.hostc.jsonl'), [...HOSTILE_EVENTS, ...(orphan ? orphanEvents : [])].map(event => JSON.stringify(event)).join('\n') + '\n');
  return tracker;
}

const baseEnv = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  ({ WL_HOST: 'testhost', WL_NOW: '2026-11-10T00:00:00Z', MESH_WORK_READ_CMD: READER, MESH_WORK_WRITE_CMD: WRITER,
    MESH_WORK_READ_TIMEOUT: '90', ...extra });

async function start(prefix: string, extra: NodeJS.ProcessEnv): Promise<Mesh> {
  const mesh = await startMesh(prefix, baseEnv(extra));
  meshes.push(mesh);
  return mesh;
}

before(async () => {
  if (skip) return;
  tracked = await start('workui-', { WL_HOME: temporaryTracker() });
  orphanTracked = await start('workui-orphan-', { WL_HOME: temporaryTracker(true) });
  untracked = await start('workui-none-', { WL_HOME: path.join(os.tmpdir(), 'work-view-no-such-tracker') });
  noReader = await start('workui-503-', { WL_HOME: temporaryTracker(), MESH_WORK_READ_CMD: path.join(os.tmpdir(), 'work-view-no-such-program') });
  browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
});
// A page left open keeps loading the machine for the tests after it.
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close().catch(() => undefined);
});
after(async () => {
  for (const context of contexts) await context.close().catch(() => undefined);
  await browser?.close();
  for (const mesh of meshes) await mesh.stop();
  for (const directory of scratch) fs.rmSync(directory, { recursive: true, force: true });
});

type Session = { page: Page; problems: string[]; requests: string[] };

async function signedIn(mesh: Mesh, locale: string, width: number): Promise<Session> {
  const context = await browser.newContext({ locale, viewport: { width, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  page.setDefaultTimeout(180_000);
  const problems: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', error => problems.push(String(error)));
  page.on('console', message => { if (/Content Security Policy|violat/i.test(message.text())) problems.push(message.text()); });
  page.on('request', request => { const { pathname } = new URL(request.url()); if (pathname.startsWith('/api/work')) requests.push(pathname); });
  await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`, { timeout: 180_000 });
  await page.goto(`${mesh.base}/`, { timeout: 180_000 });
  await page.waitForSelector('#btn-projects', { state: 'attached' });
  // A click before the page knows its mesh is ignored by the app: wait for it.
  await page.waitForFunction('typeof meshContext !== "undefined" && meshContext !== null');
  return { page, problems, requests };
}

async function enterProjects(page: Page, width: number): Promise<void> {
  if (width <= 600) {
    await openMobileActions(page);
    await page.locator('[data-mobile-action="btn-projects"]').click();
  } else {
    await page.locator('#btn-projects').click();
  }
  await page.locator('#projects').waitFor({ state: 'visible' });
}

/** Whether a root is switched on (not `hidden`): the old workspace root may be empty, which Playwright counts as invisible. */
const shown = (page: Page, selector: string): Promise<boolean> =>
  page.evaluate(target => !(document.querySelector(target) as HTMLElement).hidden, selector);

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false }); }
}

async function noOverflow(page: Page): Promise<void> {
  const result = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    root: (document.querySelector('#projects') as HTMLElement).scrollWidth - (document.querySelector('#projects') as HTMLElement).clientWidth,
    wide: [...document.querySelectorAll<HTMLElement>('#work-root *')].filter(node => node.getBoundingClientRect().right > innerWidth + 1)
      .slice(0, 5).map(node => `${node.tagName}.${node.className}`),
  }));
  assert.equal(result.page, 0, 'document scrollWidth equals clientWidth');
  assert.equal(result.root, 0, '#projects scrollWidth equals clientWidth');
  assert.deepEqual(result.wide, [], 'nothing extends past the viewport');
}

// The entry overview, or an error that says what the page showed instead (a loaded machine makes timeouts ambiguous).
async function waitForEntry(page: Page): Promise<void> {
  try {
    await page.locator('.work-overview-product').first().waitFor();
  } catch (error) {
    const shown = await page.evaluate(() => JSON.stringify({
      root: document.querySelector('#work-root')?.textContent, status: document.querySelector('#projects-module-status')?.textContent,
      projecting: document.body.classList.contains('projecting'), stopped: (window as unknown as { meshStopped?: boolean }).meshStopped ?? null,
    }));
    throw new Error(`the entry list did not appear: ${shown}`, { cause: error });
  }
}

async function openRelayProject(page: Page): Promise<void> {
  await waitForEntry(page);
  await page.locator('.work-overview-product[data-product="relay"]').click();   // the product's view lists its projects
  await page.locator('.work-entry-project', { hasText: 'Delivery rollout' }).click();
  await page.locator('.work-tab[aria-selected="true"]').waitFor();
}

for (const width of WIDTHS) {
  describe(`Projects view at ${width}px`, { skip }, () => {
    test('the entry overview shows the products with progress and blockers, a product view its projects and "no project" line', { timeout: 900_000 }, async () => {
      const { page, problems, requests } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await waitForEntry(page);
      assert.deepEqual(requests.filter(request => request === '/api/work/v1').length >= 2, true, 'products and projects are read');
      assert.equal(await shown(page, '#work-root'), true);
      assert.equal(await shown(page, '#projects-root'), false, 'the old workspace is not shown by default');
      assert.equal(await page.locator('#btn-projects-menu').isVisible(), width <= 760, 'contextual navigation stays mobile-only');
      if (width <= 760) {
        await page.locator('#btn-projects-menu').click();
        assert.equal(await shown(page, '#work-root'), true, 'opening project navigation preserves the tracker view');
        assert.equal(await page.locator('#work-rail').isVisible(), true);
        await page.locator('#btn-close-sessions').click();
      }
      assert.deepEqual(await page.locator('.work-overview-product').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.product)),
        ['gateway', 'relay', 'supplies'], 'the top products of each zone, in taxonomy order');
      assert.equal(await page.locator('.work-entry-project').count(), 0, 'the projects are in the product views and the rail');
      assert.ok(await page.locator('.work-bar[role=progressbar]').count() > 0);
      assert.ok(await page.locator('.work-blockers.has').count() > 0, 'a blocker count is shown');
      await noOverflow(page);
      await shot(page, `entry-${width}`);
      await page.locator('.work-overview-product[data-product="relay"]').click();
      assert.ok(await page.locator('.work-entry-project', { hasText: 'Delivery rollout' }).isVisible());
      assert.deepEqual(await page.locator('.work-product-view .work-overview-product').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.product)),
        ['relay-core', 'relay-edge'], 'the child products, each a way to its view');
      await page.locator('.work-product-view .work-back').click();
      await page.locator('.work-overview-product[data-product="gateway"]').click();
      assert.ok(await page.locator('.work-entry-noproject', { hasText: 'No project' }).first().isVisible());
      assert.equal(await page.locator('.work-entry-empty').count(), 0);
      await noOverflow(page);
      assert.deepEqual(problems, []);
    });

    test('recorded sessions are explicit, read-only and recover after a failed read', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      const block = page.locator('.work-project-sessions');
      await page.route('**/api/work/v1', async route => {
        const request = route.request().postDataJSON();
        if (request?.op === 'sessions-of') await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        else await route.continue();
      });
      await block.locator('summary').click();
      await block.getByText('Sessions unavailable. Close and reopen to retry.').waitFor();
      await block.locator('summary').click();
      await page.unroute('**/api/work/v1');
      await block.locator('summary').click();
      await block.getByText(/current activity is unknown/).waitFor();
      await block.getByText('<b>hostile-session</b>', { exact: true }).waitFor();
      assert.equal(await block.locator('b, a, button').count(), 0, 'tracker text stays inert and no live session is inferred');
      await block.locator('summary').click();
      await page.route('**/api/work/v1', async route => {
        if (route.request().postDataJSON()?.op !== 'sessions-of') return route.continue();
        const response = await route.fetch(), body = await response.json();
        body.truncated = true;
        await route.fulfill({ response, body: JSON.stringify(body) });
      });
      await block.locator('summary').click();
      await block.getByText('The source is incomplete or reported warnings; names or the list may be partial.').waitFor();
      await page.unroute('**/api/work/v1');
      await noOverflow(page);
    });

    test('leaving a project cancels a pending recorded-sessions read', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      let release!: () => void, started!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const requested = new Promise<void>(resolve => { started = resolve; });
      const failed = page.waitForEvent('requestfailed', { predicate: request => request.url().endsWith('/api/work/v1')
        && request.postDataJSON()?.op === 'sessions-of', timeout: 5000 });
      await page.route('**/api/work/v1', async route => {
        if (route.request().postDataJSON()?.op === 'sessions-of') {
          started(); await held; await route.continue().catch(() => undefined);
        } else await route.continue();
      });
      await page.locator('.work-project-sessions summary').click();
      await requested;
      await page.locator('.work-project-head .work-back').click();
      await failed;
      release();
      await page.unroute('**/api/work/v1');
      await waitForEntry(page);
    });

    test('a project opens on five tabs that switch by mouse and by keyboard', { timeout: 900_000 }, async () => {
      const { page, problems } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      const tabs = page.locator('.work-tab');
      assert.deepEqual(await tabs.allTextContents(), ['Pick up', 'Board', 'Timeline', 'Dependencies', 'Questions']);
      assert.equal(await page.locator('#work-root [role=tablist] [role=tab]').count(), 5);
      assert.equal(await page.locator('#work-panel-reprise').isVisible(), true);
      await page.locator('#work-panel-reprise .work-card').first().waitFor();
      await shot(page, `reprise-${width}`);
      await tabs.nth(1).click();
      assert.equal(await page.locator('#work-tab-board').getAttribute('aria-selected'), 'true');
      assert.equal(await page.locator('#work-panel-board .work-column').count(), 4);
      assert.ok(await page.locator('#work-panel-board .work-card').count() >= 3);
      await noOverflow(page);
      await shot(page, `board-${width}`);
      await tabs.nth(2).click();
      assert.ok(await page.locator('#work-panel-frise .work-frise-row').count() >= 3);
      assert.ok(await page.locator('#work-panel-frise .work-bar-span').count() >= 3);
      assert.ok(await page.locator('#work-panel-frise .work-frise-facts', { hasText: 'created' }).count() >= 3);
      const overlaps = await page.evaluate(() => {
        const today = document.querySelector('.work-frise-today')!.getBoundingClientRect();
        return [...document.querySelectorAll('.work-frise-edge')].filter(edge => {
          const box = edge.getBoundingClientRect();
          return box.left < today.right && today.left < box.right && box.top < today.bottom && today.top < box.bottom;
        }).length;
      });
      assert.equal(overlaps, 0, 'the Today label does not cover an edge date');
      await noOverflow(page);
      await shot(page, `frise-${width}`);
      await tabs.nth(3).click();
      await page.locator('#work-panel-deps .work-dep-level').first().waitFor();
      assert.ok(await page.locator('#work-panel-deps', { hasText: 'Level 0' }).isVisible());
      assert.equal(await page.locator('#work-panel-deps', { hasText: 'Level 1: waits on level 0 or lower' }).count(), 1, 'the level heading names the level below');
      assert.ok(await page.locator('#work-panel-deps .work-dep-state').count() > 0, 'the state of each target is a word');
      await noOverflow(page);
      await shot(page, `deps-${width}`);
      // keyboard: arrows move and select, Home and End jump, only the selected tab is in the tab order
      await tabs.nth(0).focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.locator('#work-tab-board').getAttribute('aria-selected'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'work-tab-board');
      await page.keyboard.press('End');
      assert.equal(await page.locator('#work-tab-questions').getAttribute('aria-selected'), 'true');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.locator('#work-tab-reprise').getAttribute('aria-selected'), 'true', 'wraps around');
      await page.keyboard.press('ArrowLeft');
      assert.equal(await page.locator('#work-tab-questions').getAttribute('aria-selected'), 'true');
      await page.keyboard.press('Home');
      assert.equal(await page.locator('#work-tab-reprise').getAttribute('aria-selected'), 'true');
      assert.equal(await page.locator('.work-tab[tabindex="0"]').count(), 1);
      assert.deepEqual(problems, []);
    });

    test('touch targets are at least 44 px and the focus ring is visible', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      const small = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#work-root button')]
        .filter(node => node.offsetParent !== null && node.getBoundingClientRect().height < 43.5)
        .map(node => `${node.className}:${Math.round(node.getBoundingClientRect().height)}`));
      assert.deepEqual(small, []);
      await page.keyboard.press('Shift');   // keyboard modality: :focus-visible applies to the next focus()
      await page.locator('.work-tab').first().focus();
      const outline = await page.evaluate(() => getComputedStyle(document.activeElement as Element).outlineStyle);
      assert.notEqual(outline, 'none');
    });

    test('a dependency preview preserves the source answer draft and can retry a failed read', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(orphanTracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      await page.locator('.work-tab').nth(1).click();
      await page.locator('#work-panel-board .work-card', { hasText: '<script>window.__pwn=2</script>' }).click();
      const pane = page.locator('.work-detail-pane');
      await pane.locator('.work-detail-heading').waitFor();
      const draft = pane.getByLabel('Your answer').first();
      await draft.fill('retain draft');
      const preview = pane.locator('.work-dep-preview', { hasText: 'Preview T-3c4d' });
      await page.route('**/api/work/v1', async route => {
        const request = route.request().postDataJSON();
        if (request?.op === 'task' && request?.args?.id === 'T-3c4d')
          await route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
        else await route.continue();
      });
      await preview.locator('summary').click();
      await preview.getByText('Preview unavailable. Close and reopen to retry.').waitFor();
      assert.equal(await draft.inputValue(), 'retain draft');
      await preview.locator('summary').click();
      await page.unroute('**/api/work/v1');
      await preview.locator('summary').click();
      await preview.locator('.work-dep-preview-content strong').waitFor();
      assert.equal(await draft.inputValue(), 'retain draft');
      assert.equal(await pane.locator('.work-detail-heading').count(), 1, 'source task remains open');
      await preview.locator('summary').click();
      let release!: () => void, started!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const requested = new Promise<void>(resolve => { started = resolve; });
      await page.route('**/api/work/v1', async route => {
        const request = route.request().postDataJSON();
        if (request?.op === 'task' && request?.args?.id === 'T-3c4d') {
          started(); await held; await route.continue().catch(() => undefined);
        } else await route.continue();
      });
      await preview.locator('summary').click();
      await requested;
      await preview.locator('summary').click();
      release();
      await page.waitForFunction(() => document.querySelector('.work-dep-preview-content')?.childElementCount === 0);
      assert.equal(await draft.inputValue(), 'retain draft', 'late preview cannot replace the source draft');
      await page.unroute('**/api/work/v1');
      await noOverflow(page);
    });

    for (const lone of [false, true]) test(`background replacement cancels old preview (${lone ? 'unassigned' : 'project'})`, { timeout: 900_000 }, async () => {
      const { page } = await signedIn(orphanTracked, 'en-US', width);
      await enterProjects(page, width);
      if (lone) {
        const toggle = page.locator('.work-qsection-toggle'); await toggle.waitFor();
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
        await page.locator('.work-entry-questions .work-qrow-open[data-task="T-7e7e"]').click();
      } else {
        await openRelayProject(page);
        await page.locator('.work-tab').nth(1).click();
        await page.locator('#work-panel-board .work-card', { hasText: '<script>window.__pwn=2</script>' }).click();
      }
      const scope = page.locator(lone ? '.work-qsheet' : '.work-detail-pane');
      await scope.locator('.work-detail-heading').waitFor();
      const source = lone ? 'T-7e7e' : 'T-8e8e';
      const draft = scope.getByLabel('Your answer').first();
      await draft.fill('draft remains while focused');
      let release!: () => void, started!: () => void, changed = false, previews = 0;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const pending = new Promise<void>(resolve => { started = resolve; });
      const aborted = page.waitForEvent('requestfailed', {timeout:90_000, predicate: request => {
        const body = request.postDataJSON();
        return body?.op === 'task' && body?.args?.id === 'T-3c4d';
      }});
      let wasAborted = false;
      void aborted.then(() => { wasAborted = true; }, () => undefined);
      void aborted.catch(() => undefined);
      await page.route('**/api/work/v1', async route => {
        const body = route.request().postDataJSON();
        if (body?.op === 'task' && body?.args?.id === 'T-3c4d') {
          const response = await route.fetch();
          if (++previews === 1) { started(); await gate; }
          await route.fulfill({response}).catch(() => undefined);
        } else if (changed && body?.op === 'task' && body?.args?.id === source) {
          const response = await route.fetch();
          const data = await response.json();
          data.task.title = 'Updated preview source';
          await route.fulfill({response,json:data});
        } else await route.continue();
      });
      try {
        await scope.locator('.work-dep-preview', {hasText:'Preview T-3c4d'}).locator('summary').click();
        await pending;
        await draft.focus();
        changed = true;
        await scope.locator('.work-sheet-refresh-status').waitFor({state:'visible',timeout:90_000});
        assert.equal(await draft.inputValue(),'draft remains while focused');
        assert.equal(await draft.evaluate(node => node === document.activeElement),true);
        assert.equal(wasAborted,false,'the open preview remains alive while the draft blocks replacement');
        await draft.fill('');
        const back = scope.locator(lone ? '.work-back' : '.work-detail-close');
        await back.focus();
        assert.equal(await back.evaluate(node => node === document.activeElement),true);
        await scope.locator('.work-detail-heading', {hasText:'Updated preview source'}).waitFor({timeout:90_000});
        assert.equal(await back.evaluate(node => node === document.activeElement),true);
        await aborted;
        assert.equal(previews,1,'replacement does not automatically reopen the old preview');
        await scope.locator('.work-dep-preview', {hasText:'Preview T-3c4d'}).locator('summary').click();
        await scope.locator('.work-dep-preview', {hasText:'Preview T-3c4d'}).locator('strong').waitFor({timeout:5000});
        assert.equal(previews,2,'the replacement preview uses a fresh scope');
      } finally {
        release();
        await page.unrouteAll({behavior:'wait'});
        await aborted.catch(() => undefined);
      }
    });

    test('closing a task aborts held previews and frees the shared read slots', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(orphanTracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      await page.locator('.work-tab').nth(1).click();
      await page.locator('#work-panel-board .work-card', { hasText: '<script>window.__pwn=2</script>' }).click();
      const pane = page.locator('.work-detail-pane');
      await pane.locator('.work-detail-heading').waitFor();
      let release!: () => void, started!: () => void, count = 0;
      const held = new Promise<void>(resolve => { release = resolve; });
      const both = new Promise<void>(resolve => { started = resolve; });
      await page.route('**/api/work/v1', async route => {
        const request = route.request().postDataJSON();
        if (request?.op === 'task' && ['T-3c4d', 'T-1a2b'].includes(request?.args?.id)) {
          if (++count === 2) started();
          await held; await route.continue().catch(() => undefined);
        } else await route.continue();
      });
      await pane.locator('.work-dep-preview', { hasText: 'Preview T-3c4d' }).locator('summary').click();
      await pane.locator('.work-dep-preview', { hasText: 'Preview T-1a2b' }).locator('summary').click();
      await both;
      await pane.locator('.work-detail-close').click();
      const read = page.waitForResponse(response => response.url().endsWith('/api/work/v1')
        && response.request().postDataJSON()?.op === 'project', { timeout: 5000 });
      await page.locator('.work-refresh').click();
      assert.equal((await read).status(), 200, 'a later project read acquires a freed slot');
      assert.equal(count, 2, 'both preview reads were started');
      release();
      await page.unroute('**/api/work/v1');
    });

    test('leaving an unassigned task aborts its previews without losing its place', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(orphanTracked, 'en-US', width);
      await enterProjects(page, width);
      const toggle = page.locator('.work-qsection-toggle');
      await toggle.waitFor();
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
      await page.locator('.work-entry-questions .work-qrow-open[data-task="T-7e7e"]').click();
      await page.locator('.work-detail-heading', { hasText: 'Unassigned preview source' }).waitFor();
      let release!: () => void, started!: () => void, count = 0;
      const held = new Promise<void>(resolve => { release = resolve; });
      const both = new Promise<void>(resolve => { started = resolve; });
      await page.route('**/api/work/v1', async route => {
        const request = route.request().postDataJSON();
        if (request?.op === 'task' && ['T-3c4d', 'T-1a2b'].includes(request?.args?.id)) {
          if (++count === 2) started();
          await held; await route.continue().catch(() => undefined);
        } else await route.continue();
      });
      await page.locator('.work-dep-preview', { hasText: 'Preview T-3c4d' }).locator('summary').click();
      await page.locator('.work-dep-preview', { hasText: 'Preview T-1a2b' }).locator('summary').click();
      await both;
      await page.locator('#projects-return').click();
      await page.waitForFunction(() => !document.body.classList.contains('projecting'));
      const read = page.waitForResponse(response => response.url().endsWith('/api/work/v1')
        && response.request().postDataJSON()?.op === 'task', { timeout: 5000 });
      await enterProjects(page, width);
      assert.equal((await read).status(), 200, 'reopening reads the remembered task through a freed slot');
      await page.locator('.work-detail-heading', { hasText: 'Unassigned preview source' }).waitFor({ timeout: 5000 });
      release();
      await page.unroute('**/api/work/v1');
    });

    for (const lone of [false, true]) test(`preview remains usable after answer reread fails (${lone ? 'unassigned' : 'project'})`, { timeout: 900_000 }, async () => {
      const { page } = await signedIn(orphanTracked, 'en-US', width);
      await enterProjects(page, width);
      if (lone) {
        const toggle = page.locator('.work-qsection-toggle'); await toggle.waitFor();
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
        await page.locator('.work-entry-questions .work-qrow-open[data-task="T-7e7e"]').click();
      } else {
        await openRelayProject(page);
        await page.locator('.work-tab').nth(1).click();
        await page.locator('#work-panel-board .work-card', { hasText: '<script>window.__pwn=2</script>' }).click();
      }
      const scope = page.locator(lone ? '.work-qsheet' : '.work-detail-pane');
      await scope.locator('.work-detail-heading').waitFor();
      const question = lone ? 'N-0000a0a4' : 'N-0000a0a1';
      const source = lone ? 'T-7e7e' : 'T-8e8e';
      const preview = scope.locator('.work-dep-preview', { hasText: 'Preview T-3c4d' });
      await preview.locator('summary').click();
      await preview.locator('strong').waitFor();
      let answered = false;
      await page.route('**/api/work/v1', async route => {
        const request = route.request().postDataJSON();
        if (request?.op === 'answer') {
          answered = true;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: question, owner_verified: true }) });
        } else if (answered && request?.op === 'task' && request?.args?.id === source)
          await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        else await route.continue();
      });
      const item = scope.locator(`[data-question-id="${question}"]`);
      await item.getByLabel('Your answer').fill('recorded answer');
      await item.getByRole('button', { name: 'Send answer' }).click();
      await scope.locator('.work-qsheet-reread').waitFor();
      await preview.locator('summary').click();
      await preview.locator('summary').click();
      await preview.locator('strong').waitFor({ timeout: 5000 });
      await page.unroute('**/api/work/v1');
    });

    test('a task opens its detail; hostile text stays inert; Escape closes the detail first', { timeout: 900_000 }, async () => {
      const { page, problems } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      await page.locator('.work-tab').nth(1).click();
      await noOverflow(page);
      const hostile = page.locator('#work-panel-board .work-card', { hasText: '<script>window.__pwn=2</script>' });
      await hostile.waitFor();
      assert.ok((await hostile.textContent())!.includes('<img src=x onerror=window.__pwn=1>'), 'markup is shown as text');
      assert.equal(await page.locator('#work-root img, #work-root script, #work-root b, #work-root i').count(), 0, 'no element was created from data');
      assert.equal(await page.evaluate(() => (window as unknown as { __pwn?: number }).__pwn), undefined);
      await hostile.click();
      const pane = page.locator('.work-detail-pane');
      await pane.locator('.work-detail-heading').waitFor();
      assert.ok((await pane.textContent())!.includes('hostile-session'), 'the session name is shown');
      assert.ok((await pane.textContent())!.includes('<b>hostile-session</b>'), 'as text, not as markup');
      const recorded = pane.locator('.work-task-session');
      assert.equal(await recorded.count(), 2);
      const branch = recorded.filter({ hasText: 'hostile-session' });
      assert.ok((await branch.textContent())!.includes('Branch: feat/<i>x</i>'));
      assert.ok(!(await branch.textContent())!.includes('Repository:'), 'missing repository has no label');
      const repo = recorded.filter({ hasText: 'repo-session' });
      assert.ok((await repo.textContent())!.includes('Repository: project'), 'the reader supplies the repository basename');
      assert.ok(!(await repo.textContent())!.includes('Branch:'), 'missing branch has no label');
      assert.ok((await pane.textContent())!.includes('current activity is unknown'));
      await noOverflow(page);
      assert.equal(await pane.locator('a, button:not(.work-detail-close):not(.work-answer-send)').count(), 0, 'sessions are plain text, not clickable');
      assert.ok(await pane.locator('.work-event-inferred').count() >= 1, 'an inferred event is marked');
      assert.ok(await pane.locator('.work-prov-inferred').count() >= 1, 'with a word as well as a style');
      assert.ok(await pane.locator('.work-dep-state').count() >= 1, 'blocked_by shows the state of its target');
      const answered = pane.locator('.work-question-answered[data-question-id="N-0000a0a2"]');
      assert.equal(await answered.locator('.work-answer-text').textContent(), HOSTILE_ANSWER, 'the answer is shown, as text');
      const meta = (await answered.locator('.work-answer-meta').textContent())!;
      assert.ok(meta.includes("owner's answer as relayed by asking-session, not verified"), `a relayed, unverified claim: ${meta}`);
      assert.ok(!meta.includes('answered by') && !meta.includes('stated answerer'), `no bare attribution, no label for owner: ${meta}`);
      assert.equal(await answered.locator('.work-answer-meta *').count(), 0, 'the provenance is text only');
      assert.equal(await answered.locator('.work-answer-hint').textContent(), 'This answer was relayed by an agent and is not verified. You can give your own answer here; it replaces the relayed one.',
        'a question answered only by a relay can still be answered by the owner');
      assert.equal(await answered.locator('[data-work-answer-slot] form.work-answer-form').count(), 1);
      const forged = (await pane.locator('[data-question-id="N-0000a0a3"] .work-answer-meta').textContent())!;
      assert.ok(forged.startsWith('answer as relayed by other-session, not verified'), `a claimed verification stays a relayed claim: ${forged}`);
      assert.ok(forged.includes('stated answerer: Owner (verified, in person)') && !forged.includes("owner's answer"), `the label is shown as stated, not as fact: ${forged}`);
      const open = pane.locator('.work-question-open[data-question-id="N-0000a0a1"]');
      assert.equal(await open.locator('.work-answer-hint').textContent(), 'Answer below, or in an agent session with mesh-work.', 'an open question says where to answer');
      const slot = open.locator('.work-answer-area[data-work-answer-for="N-0000a0a1"] [data-work-answer-slot="N-0000a0a1"]');
      assert.equal(await slot.count(), 1, 'the reply slot is there');
      assert.equal(await slot.getByLabel('Your answer').count(), 1, 'with a labelled field');
      assert.equal(await slot.getByRole('button', { name: 'Send answer' }).count(), 1, 'and a send button');
      assert.equal(await page.evaluate(() => (window as unknown as { __pwn?: number }).__pwn), undefined, 'the answer text stays inert');
      await noOverflow(page);
      await shot(page, `detail-${width}`);
      assert.equal(await page.locator('#work-panel-board').isVisible(), width > 760, 'a phone shows the detail in place of the board');
      await page.keyboard.press('Escape');
      assert.equal(await pane.isVisible(), false, 'Escape closes the detail');
      assert.equal(await page.evaluate(() => document.body.classList.contains('projecting')), true, 'and stays in Projects');
      await page.locator('#work-panel-board .work-card[data-task="T-3c4d"]').click();
      await pane.locator('.work-detail-heading').waitFor();
      assert.ok(await pane.locator('li', { hasText: 'waiting for slot confirmation' }).count() >= 1, 'an open blocker is listed');
      assert.deepEqual(problems, []);
    });

    test('the old view stays reachable through a persisted switch', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await waitForEntry(page);
      const toggle = page.locator('#projects-view-switch');
      assert.equal((await toggle.textContent())?.trim(), 'Old view');
      await toggle.click();
      assert.equal(await shown(page, '#work-root'), false);
      assert.equal(await shown(page, '#projects-root'), true);
      assert.equal((await toggle.textContent())?.trim(), 'New view');
      await page.reload();
      await page.locator('#projects').waitFor({ state: 'visible' });
      assert.equal(await shown(page, '#work-root'), false, 'the choice survives a reload');
      assert.equal(await shown(page, '#projects-root'), true);
      await toggle.click();
      await waitForEntry(page);
      assert.equal(await shown(page, '#work-root'), true);
    });

    test('no tracker: a plain empty state that offers the old view', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(untracked, 'en-US', width);
      await enterProjects(page, width);
      const empty = page.locator('.work-error[data-kind="no-tracker"]');
      await empty.waitFor();
      assert.equal((await empty.locator('.work-error-title').textContent())?.trim(), 'No tracker found');
      const advice = (await empty.locator('.work-error-text').textContent()) ?? '';
      assert.match(advice, /mesh-work/, 'the empty state says which tools start the tracker');
      assert.match(advice, /work_add_product/, 'the advice names the tool that creates a product');
      assert.match(advice, /work_add_project/, 'the advice names the tool that creates a project');
      assert.match(advice, /WL_HOME/, 'the advice covers an existing tracker that WL_HOME must name');
      assert.match(advice, /“Try again”/, 'the advice names the retry button');
      assert.equal(await empty.getByRole('button', { name: 'Try again' }).count(), 1, 'the advice names a button that is there');
      await noOverflow(page);
      await shot(page, `empty-${width}`);
      await empty.getByRole('button', { name: 'Use the old view' }).click();
      assert.equal(await shown(page, '#projects-root'), true);
      assert.equal(await shown(page, '#work-root'), false);
    });

    test('program missing: explain the unavailable reader and offer retry or the old view', { timeout: 900_000 }, async () => {
      const { page, requests } = await signedIn(noReader, 'en-US', width);
      await enterProjects(page, width);
      const unavailable = page.locator('.work-error[data-kind="not-available"]');
      await unavailable.waitFor();
      assert.equal((await unavailable.locator('.work-error-title').textContent())?.trim(), 'Reading failed');
      assert.equal(await shown(page, '#work-root'), true);
      assert.equal(await shown(page, '#projects-root'), false);
      assert.equal(await page.locator('#projects-fallback-notice').isVisible(), false);
      const stored = (): Promise<string[]> => page.evaluate(() => Object.keys(localStorage).filter(key => key.endsWith('.projects.legacy')));
      assert.deepEqual(await stored(), [], 'unavailability does not store a display choice');
      assert.ok(await unavailable.getByRole('button', { name: 'Try again' }).isVisible());
      assert.ok(await unavailable.getByRole('button', { name: 'Use the old view' }).isVisible());
      const before = requests.length;
      await unavailable.getByRole('button', { name: 'Try again' }).click();
      await page.waitForFunction(() => document.querySelector('.work-error[data-kind="not-available"]') !== null);
      assert.ok(requests.length > before, 'retry asks again');
      await noOverflow(page);
      await shot(page, `unavailable-${width}`);
      await unavailable.getByRole('button', { name: 'Use the old view' }).click();
      assert.equal(await shown(page, '#projects-root'), true);
      assert.deepEqual(await stored(), [], 'temporary access does not store a preference');
      await page.reload();
      await page.waitForFunction('typeof meshContext !== \"undefined\" && meshContext !== null');
      await enterProjects(page, width);
      await page.locator('.work-error[data-kind=\"not-available\"]').waitFor();
      assert.equal(await shown(page, '#projects-root'), false, 'a reload returns to the work view');
    });

    test('a recovered reader opens the work view after retry', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(tracked, 'en-US', width);
      await page.route('**/api/work/v1', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'not_available' } }) }));
      await enterProjects(page, width);
      const unavailable = page.locator('.work-error[data-kind="not-available"]');
      await unavailable.waitFor();
      await page.unroute('**/api/work/v1');
      await unavailable.getByRole('button', { name: 'Try again' }).click();
      await page.locator('.work-entry-questions').waitFor();
      assert.equal(await shown(page, '#work-root'), true);
      assert.equal(await shown(page, '#projects-root'), false);
      await noOverflow(page);
    });

    test('a project opened from a product returns focus to that product row after "Back to products"', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      await page.locator('.work-back').click();
      await waitForEntry(page);
      assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.product), 'relay', 'focus is on the row of the product of the project');
      assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
    });

    test('Escape with focus on the page body closes an open detail before leaving Projects', { timeout: 900_000 }, async () => {
      const { page } = await signedIn(tracked, 'en-US', width);
      await enterProjects(page, width);
      await openRelayProject(page);
      await page.locator('.work-tab').nth(1).click();
      await page.locator('#work-panel-board .work-card[data-task="T-3c4d"]').click();
      await page.locator('.work-detail-pane .work-detail-heading').waitFor();
      await page.evaluate(() => (document.activeElement as HTMLElement).blur());
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.work-detail-pane').isVisible(), false);
      assert.equal(await page.evaluate(() => document.body.classList.contains('projecting')), true);
    });
  });
}

describe('Projects view in French', { skip }, () => {
  test('tabs and empty state are in French', { timeout: 900_000 }, async () => {
    const { page } = await signedIn(tracked, 'fr-FR', 390);
    await enterProjects(page, 390);
    await openRelayProject(page);
    assert.deepEqual(await page.locator('.work-tab').allTextContents(), ['Reprise', 'Tableau', 'Frise', 'Dépendances', 'Questions']);
    await shot(page, 'french-390');
    const none = await signedIn(untracked, 'fr-FR', 390);
    await enterProjects(none.page, 390);
    await none.page.locator('.work-error[data-kind="no-tracker"]').waitFor();
    assert.equal((await none.page.locator('.work-error-title').textContent())?.trim(), 'Aucun suivi trouvé');
    const advice = (await none.page.locator('.work-error-text').textContent()) ?? '';
    assert.match(advice, /outils mesh-work/, 'the French advice says which tools start the tracker');
    assert.match(advice, /work_add_product/, 'the French advice names the tool that creates a product');
    assert.match(advice, /work_add_project/, 'the French advice names the tool that creates a project');
    assert.match(advice, /WL_HOME/, 'the French advice covers an existing tracker that WL_HOME must name');
    assert.match(advice, /« Réessayer »/, 'the French advice names the retry button');
    // Counted in the Projects view: these servers run no PTY host, so the session status line above it may offer
    // its own « Réessayer » (the terminal host is not answering), depending on how long the server has been up.
    assert.equal(await none.page.locator('#work-root').getByRole('button', { name: 'Réessayer' }).count(), 1);
  });
});
