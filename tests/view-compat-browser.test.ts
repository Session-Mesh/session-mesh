// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Compatibility baseline (C1-C6): what users do with the panel today must keep working under the hardened /view.
// Replaces tests/browser/test_view_compat.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
import assert from 'node:assert/strict';
import {after, afterEach, before, describe, test} from 'node:test';
import type {BrowserContext, Browser, Page} from 'playwright-core';
import {STYLE_COLOR, describeView, freshDir, gotoOk, launchBrowser, png, policyProxy, readmeDoc, reportDoc, signedContext, skip, ui, writeDoc} from './browser-fixtures/batch2-support.ts';
import {TerminalMesh} from './terminal-browser-lib.ts';

declare const panes: {id: string; identityLoad?: string}[];
declare function openWeb(target: string): void;

describe('view compatibility', {skip}, () => {
  const mesh = new TerminalMesh();
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  before(async () => { await mesh.start(); browser = await launchBrowser(); });
  after(async () => { await browser?.close(); await mesh.stop(); });
  afterEach(async () => { for (const context of contexts.splice(0)) await context.close(); });

  async function page(): Promise<Page> {
    const context = await signedContext(browser, mesh);
    contexts.push(context);
    return context.newPage();
  }
  const viewUrl = async (target: string): Promise<string> => mesh.base + (await describeView(mesh, target)).url;

  async function assertReportAssetsLoad(tab: Page, home: string, origin = mesh.base): Promise<void> {
    await gotoOk(tab, origin + (await describeView(mesh, reportDoc(home))).url);
    assert.equal(await tab.$eval('#mark', e => getComputedStyle(e).color), STYLE_COLOR);
    await tab.waitForFunction(() => (document.getElementById('logo') as HTMLImageElement).complete);
    assert.ok(await tab.$eval('#logo', e => (e as HTMLImageElement).naturalWidth) > 0);
  }

  test('c1: a report loads its relative CSS and image', async () => {
    await assertReportAssetsLoad(await page(), freshDir(mesh));
  });

  test('c2: a report runs its inline script', async () => {
    const tab = await page();
    await gotoOk(tab, await viewUrl(reportDoc(freshDir(mesh))));
    assert.equal(await tab.evaluate(() => document.body.dataset.ran), '1');
  });

  test('c3: Markdown renders mermaid, highlighting, image, table and task list', async () => {
    const tab = await page();
    await gotoOk(tab, await viewUrl(readmeDoc(freshDir(mesh))));
    await tab.waitForSelector('pre.mermaid svg', {timeout: 15000});
    assert.ok(await tab.locator('code.hljs .hljs-keyword').count() > 0);
    await tab.waitForFunction(() => [...document.images].every(image => image.complete));
    assert.ok(await tab.$eval('#doc img', e => (e as HTMLImageElement).naturalWidth) > 0);
    assert.equal(await tab.locator('#doc table td').count(), 2);
    assert.equal(await tab.locator('#doc input[type=checkbox]').count(), 2);
  });

  test('c4: an image opens at top level and a PDF is not sandboxed', async () => {
    const tab = await page();
    const home = freshDir(mesh);
    await gotoOk(tab, await viewUrl(writeDoc(home, 'rep/pic.png', png())));
    assert.ok(await tab.evaluate(() => document.images[0]!.naturalWidth) > 0);
    const pdf = writeDoc(home, 'rep/doc.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'));
    const described = await describeView(mesh, pdf);
    assert.equal(described.sandbox, null);
    const response = await fetch(mesh.base + described.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'application/pdf');
    assert.equal(response.headers.has('Content-Security-Policy'), false);
  });

  test("c5: the mesh frame's sandbox follows the server", async () => {
    const tab = await page();
    const home = freshDir(mesh);
    const md = readmeDoc(home);
    const pdf = writeDoc(home, 'rep/doc.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'));
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => typeof openWeb === 'function' && panes.length > 0);
    const frame = tab.locator('iframe.web:not([hidden])');

    await tab.evaluate(target => openWeb(target), md);
    await frame.waitFor();
    const expected = (await describeView(mesh, md)).sandbox;
    assert.equal(await frame.getAttribute('sandbox'), expected);

    // The initial iframe load invalidates menus captured against its loading view.
    await tab.waitForFunction(target => panes.some(pane => pane.id === `web:${target}` && pane.identityLoad === 'frame-loaded'), md);
    const pane = tab.locator('section.pane', {has: frame});
    await pane.locator('[data-act="more"]').click();
    const described = tab.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/view'));
    await pane.getByRole('menuitem', {name: ui('paneActions.action.reload')}).click();
    assert.ok((await described).ok(), 'reload did not successfully re-describe the document');

    await tab.evaluate(target => openWeb(target), pdf);
    await tab.waitForFunction(() => {
      const element = document.querySelector('iframe.web:not([hidden])') as HTMLIFrameElement | null;
      return element !== null && new URL(element.src).pathname.endsWith('/doc.pdf');
    });
    assert.equal(await frame.getAttribute('sandbox'), null);
  });

  test("c6: 'self' matches the server inside the sandbox", async () => {
    const strict = "sandbox allow-scripts allow-downloads; default-src 'none'; img-src 'self'; style-src 'self'";
    const proxy = await policyProxy(mesh.base, strict);
    try {
      await assertReportAssetsLoad(await page(), freshDir(mesh), proxy.origin);
    } finally { await proxy.close(); }
  });
});
