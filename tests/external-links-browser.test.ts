// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// External terminal URLs leave the Mesh rather than occupying a web pane.
// Replaces tests/browser/test_external_links.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
import assert from 'node:assert/strict';
import {after, afterEach, before, describe, test} from 'node:test';
import type {Browser, BrowserContext, Page} from 'playwright-core';
import {closeContexts, gotoOk, launchBrowser, signedContext, skip, ui} from './browser-fixtures/batch2-support.ts';
import {TerminalMesh} from './terminal-browser-lib.ts';

declare const panes: {id?: string}[];
declare const localMesh: Promise<unknown>;
declare function openExternalTab(url: string): void;
declare function openExternalLinkMenu(url: string, x: number, y: number): void;

describe('external terminal links', {skip}, () => {
  const mesh = new TerminalMesh();
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  before(async () => { await mesh.start(); browser = await launchBrowser(); });
  after(async () => { await browser?.close(); await mesh.stop(); });
  afterEach(async () => { await closeContexts(contexts); });

  async function openMesh(): Promise<Page> {
    const context = await signedContext(browser, mesh);
    contexts.push(context);
    const page = await context.newPage();
    await gotoOk(page, mesh.base);
    // The load event precedes the boot: startMesh first awaits the translation catalogs, then lays out and restores
    // the panes. A menu built before that carries untranslated labels, and the rest of the boot can still close it.
    // The started mesh resolves at the boot's end.
    await page.evaluate(() => localMesh.then(() => undefined));
    return page;
  }

  test('an http URL uses a new browser tab, not a mesh pane', async () => {
    const page = await openMesh();
    const opened = await page.evaluate(() => {
      const seen: unknown[][] = [];
      window.open = (...args: unknown[]) => { seen.push(args); return null; };
      openExternalTab('https://example.test/a');
      return seen;
    });
    assert.deepEqual(opened, [['https://example.test/a', '_blank', 'noopener,noreferrer']]);
    assert.equal(await page.evaluate(() => panes.every(pane => !pane.id?.startsWith('web:'))), true);
  });

  test('the context action posts only the clicked http URL', async () => {
    const page = await openMesh();
    const posted: unknown[] = [];
    await page.route('**/api/external-open', async route => {
      posted.push(route.request().postDataJSON());
      await route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true}'});
    });
    await page.evaluate(() => openExternalLinkMenu('https://example.test/from-terminal', 8, 8));
    // The click only starts the request: wait for its answer, which the route gives once it has recorded it.
    const answered = page.waitForResponse('**/api/external-open');
    await page.getByRole('menuitem', {name: ui('link.openExternal')}).click();
    await answered;
    assert.deepEqual(posted, [{url: 'https://example.test/from-terminal'}]);
  });
});
