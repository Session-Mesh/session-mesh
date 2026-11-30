// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A page left open across a deploy notices the newer client (CV-1..CV-3): a bar offers the reload,
// the page reloads by itself only when that loses nothing, and "Recharger" reloads on demand.
// (The server side: tests/test_client_version.py.) Replaces tests/browser/test_client_update.py.
// Needs a Chromium (MESH_CHROMIUM=<path>) and the native PTY host (MESH_PTYHOST_CMD); skipped
// without a Chromium (MESH_REQUIRE_BROWSER=1 makes the absence a failure).
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {TerminalMesh} from './terminal-browser-lib.ts';
import {plainShell, ui} from './browser-fixtures/batch1-terminal.ts';

const skip = !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

// Script-scope bindings of static/app.js.
declare const data: any;
declare const loadedVersion: string;
declare const refresh: () => unknown;
declare let reloadIdleMs: number;
declare let lastActivity: number;
declare const line: HTMLInputElement;
declare const ctext: HTMLInputElement;
declare global {
  // eslint-disable-next-line no-var
  var __marker: boolean | undefined;
}

const BAR = '#update-bar';
const mesh = new TerminalMesh(plainShell());

async function openMesh(viewport = {width: 1000, height: 520}): Promise<Page> {
  const page = await mesh.signIn(viewport);
  await page.waitForFunction(() => typeof data !== 'undefined' && data.client_version);
  await page.evaluate(() => { window.__marker = true; });   // gone after a reload
  return page;
}

/** Every /api/sessions reply now carries this client_version (a deploy happened). */
async function announce(page: Page, version: string): Promise<void> {
  await page.route('**/api/sessions*', async route => {
    const response = await route.fetch();
    const body = await response.json() as {client_version: string};
    body.client_version = version;
    await route.fulfill({response, body: JSON.stringify(body)});
  });
}

/** Whether `action` made the page navigate (to itself) within `timeout`. */
async function reloaded(page: Page, action: () => Promise<unknown>, timeout = 4000): Promise<boolean> {
  try {
    await Promise.all([page.waitForNavigation({timeout}), action()]);
  } catch {
    return false;
  }
  await page.waitForLoadState();
  return true;
}

/** Finish page routes before the context closes: `behavior: 'wait'` keeps a route handler's exception
 * observable instead of turning an in-flight reply into an intermittent context-close race. */
export async function closeAfterRoutes(page: Pick<Page, 'unrouteAll'>, context: {close(): Promise<void>}): Promise<void> {
  try {
    await page.unrouteAll({behavior: 'wait'});
  } finally {
    await context.close();
  }
}

describe('a page left open across a deploy notices the newer client in real Chromium', {skip}, () => {
  before(async () => { await mesh.start(); await mesh.newShell('update-shell'); });
  after(() => mesh.stop());

  /** A page on the current client version, closed (after its routes) when `body` ends. */
  const stale = (body: (page: Page) => Promise<void>) => async (): Promise<void> => {
    const page = await openMesh();
    assert.equal(await page.evaluate(() => loadedVersion), await page.evaluate(() => data.client_version));
    try { await body(page); } finally { await closeAfterRoutes(page, page.context()); }
  };

  test('closing after routes waits for an active route handler', async () => {
    const page = await openMesh();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const unrouteStarted = Promise.withResolvers<void>();
    let closed = false;
    let closing: Promise<void> | undefined;
    const bounded = <T>(promise: Promise<T>, ms: number): Promise<T> => Promise.race([promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`not within ${ms} ms`)), ms))]);
    try {
      await page.route('**/api/sessions*', async route => {
        started.resolve();
        await release.promise;
        const response = await route.fetch();
        await route.fulfill({response});
        finished.resolve();
      });
      const refreshing = page.evaluate(() => refresh());
      await bounded(started.promise, 5000);
      const routedPage = {unrouteAll: async (options: {behavior: 'wait'}) => {
        assert.equal(options.behavior, 'wait');
        unrouteStarted.resolve();
        await page.unrouteAll(options);
      }};
      const closingContext = {close: async () => {
        closed = true;
        try {
          // A fulfilled route can still have an in-flight page evaluation. Settle it before the fake
          // context closes the real page.
          await bounded(refreshing, 5000);
        } finally { await page.context().close(); }
      }};
      closing = closeAfterRoutes(routedPage, closingContext);
      await bounded(unrouteStarted.promise, 5000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(closed, false);
      release.resolve();
      // Closing includes both the route drain and the separately bounded refresh.
      await bounded(closing, 15000);
      await bounded(refreshing, 5000);
      assert.ok(await bounded(finished.promise.then(() => true), 1000));
    } finally {
      release.resolve();
      if (closing === undefined) await page.context().close(); else await closing;
    }
  });

  test('closing after routes preserves a route handler error', async () => {
    const calls: string[][] = [];
    const failure = new Error('route handler failed');
    const tab = {unrouteAll: async (options: {behavior: string}) => { calls.push(['unroute_all', options.behavior]); throw failure; }};
    const context = {close: async () => { calls.push(['close']); }};
    await assert.rejects(closeAfterRoutes(tab as unknown as Pick<Page, 'unrouteAll'>, context), failure);
    assert.deepEqual(calls, [['unroute_all', 'wait'], ['close']]);
  });

  test('no bar while the version is unchanged', stale(async page => {
    await page.evaluate(() => refresh());
    assert.ok(await page.locator(BAR).isHidden());
  }));

  test('a changed version shows the bar and does not reload a busy page', stale(async page => {
    // The idle clock starts when the script loads, so a slow start alone can outlast reloadIdleMs. Age
    // the clock past the delay, then give the real input that makes the page busy.
    await page.evaluate(() => { lastActivity = performance.now() - 2 * reloadIdleMs; });
    await page.mouse.move(40, 40);
    assert.ok(await page.evaluate(() => performance.now() - lastActivity < reloadIdleMs));
    await announce(page, 'newer');
    await page.evaluate(() => refresh());
    await page.locator(BAR).waitFor({state: 'visible'});
    assert.equal((await page.locator(BAR).innerText()).trim(), ui('bar.update'));
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(await page.evaluate(() => window.__marker), true);   // recent input: not idle yet
  }));

  test('an idle page reloads by itself once per version', stale(async page => {
    await announce(page, 'newer');
    await page.evaluate(() => { reloadIdleMs = 200; });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.ok(await reloaded(page, () => page.evaluate(() => refresh())));
    assert.equal(await page.evaluate(() => window.__marker), undefined);
    // the version still differs (the test serves one no file has): no second automatic reload
    await page.waitForFunction(() => typeof data !== 'undefined' && data.client_version);
    await page.evaluate(() => { reloadIdleMs = 0; });
    assert.ok(!await reloaded(page, () => page.evaluate(() => refresh()), 1500));
    await page.locator(BAR).waitFor({state: 'visible'});
  }));

  const blockers: [string, () => void][] = [
    ["line.value = 'half a messa'", () => { line.value = 'half a messa'; }],
    ["ctext.value = 'a long draft'", () => { ctext.value = 'a long draft'; }],
    ["document.querySelector('#dlg-new').showModal()", () => (document.querySelector('#dlg-new') as HTMLDialogElement).showModal()],
  ];
  for (const [label, blocker] of blockers) {
    test(`typed text or an open dialog blocks the reload (${label})`, stale(async page => {
      await announce(page, 'newer');
      await page.evaluate(() => { reloadIdleMs = 0; });
      await page.evaluate(blocker);
      assert.ok(!await reloaded(page, () => page.evaluate(() => refresh()), 1500));
      assert.equal(await page.evaluate(() => window.__marker), true);
      await page.locator(BAR).waitFor({state: 'visible'});
    }));
  }

  test('a focused field with text blocks the reload until it is empty', stale(async page => {
    await announce(page, 'newer');
    await page.evaluate(() => { reloadIdleMs = 0; });
    await page.fill('#filter', 'abc');
    assert.ok(!await reloaded(page, () => page.evaluate(() => refresh()), 1500));
    await page.fill('#filter', '');
    assert.ok(await reloaded(page, () => page.evaluate(() => refresh())));
  }));

  test('Recharger reloads the page', stale(async page => {
    assert.ok(await reloaded(page, () => page.click('#btn-reload')));
    assert.equal(await page.evaluate(() => window.__marker), undefined);
  }));

  test('the bar reloads the page', stale(async page => {
    await announce(page, 'newer');
    await page.evaluate(() => refresh());
    assert.ok(await reloaded(page, () => page.click(BAR)));
  }));

  test('Recharger is reachable on a phone', async () => {
    const page = await openMesh({width: 390, height: 800});
    try {
      await page.click('#btn-menu');
      assert.ok(await reloaded(page, () => page.click('#btn-reload')));
    } finally { await page.context().close(); }
  });
});
