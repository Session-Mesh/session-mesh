// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import path from 'node:path';
import {test} from 'node:test';
import {chromium, type Page} from 'playwright-core';
import {Batch0Mesh, skip} from './browser-fixtures/batch0-harness.ts';
import {Agents, pageDoc, showLayout, waitLayout, webId} from './browser-fixtures/batch0-session-documents.ts';
import {AgentMesh} from './helpers/agent-mail-mesh.ts';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';

declare const meshPageCache: {awaitingControlInventory: boolean, bindings: unknown[]}|null;
declare const inventoryObserved: boolean;
declare const restoringWorkspace: boolean;
declare const controlInstance: string|null;
declare const controlProjection: Record<string, unknown[]>;

// Freeze a real incremental response. Release explicitly rather than relying on a slow
// timer: the assertion succeeds only if the page acts while the inventory is still held.
async function holdInventory(page: Page) {
  let release!: () => void;
  let captured!: () => void;
  const held = new Promise<void>(resolve => {captured = resolve;});
  const wait = new Promise<void>(resolve => {release = resolve;});
  const pattern = (url: URL) => url.pathname === '/api/sessions';
  await page.route(pattern, async route => {
    const response = await route.fetch();
    captured();
    await wait;
    await route.fulfill({response}).catch(() => {});
  });
  return {held, release: async () => {release(); await page.unroute(pattern);}};
}

test('agent document opens while the inventory response is held', {skip, timeout: 60_000}, async () => {
  const mesh = new Batch0Mesh();
  try {
    await mesh.start();
    const page = await mesh.page();
    const agents = new Agents(mesh, mesh.homeDir());
    await agents.start('control');
    await showLayout(page, mesh, ['control']);
    await page.waitForFunction(() => inventoryObserved && !restoringWorkspace);
    const inventory = await holdInventory(page);
    try {
      await inventory.held;
      const doc = pageDoc(mesh.homeDir(), 'control', 'event arrived');
      await agents.open('control', doc);
      await waitLayout(page, ['control', webId(doc)]);
      await page.frameLocator('iframe.web:not([hidden])').locator('#t').waitFor({state: 'visible'});
      assert.equal(await page.frameLocator('iframe.web:not([hidden])').locator('#t').textContent(), 'event arrived');
    } finally {await inventory.release();}
  } finally {await mesh.stop();}
});

const flockAvailable = spawnSync('flock', ['--version'], {stdio: 'ignore'}).status === 0;
test('agent document opens while the independent mailbox reader is blocked',
  {skip: skip || (!flockAvailable && 'requires flock; native provider isolation is tested separately'), timeout: 60_000}, async () => {
    const lab = await AgentMesh.start('control-lock-', ['alpha', 'beta']);
    const browser = await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM!, ['--no-sandbox']));
    try {
      const page = await browser.newPage({locale: 'en-US'});
      const signed = await page.context().request.post(`${lab.mesh.base}/login`, {form: {token: lab.mesh.token()}});
      assert.ok(signed.ok());
      await page.goto(`${lab.mesh.base}/#beta`);
      await page.waitForFunction(() => inventoryObserved && !restoringWorkspace && Array.isArray(controlProjection.opens));
      const holder = spawn('flock', ['-w', '15', path.join(lab.mesh.confDir, 'agent-mail.json.lock'),
        'sh', '-c', 'echo held; exec cat >/dev/null'], {stdio: ['pipe', 'pipe', 'ignore']});
      const closed = new Promise<void>(resolve => holder.once('close', () => resolve()));
      try {
        await new Promise<void>((resolve, reject) => {
          holder.once('error', reject);
          holder.once('close', () => reject(new Error('mailbox lock unavailable')));
          holder.stdout.once('data', () => resolve());
        });
        const doc = pageDoc(lab.mesh.home, 'control-lock', 'mailbox still locked');
        const response = await fetch(`${lab.mesh.base}/api/open`, {method: 'POST',
          headers: lab.agentHeaders(lab.agents.beta!), body: JSON.stringify({target: doc})});
        assert.equal(response.status, 200);
        await page.frameLocator('iframe.web:not([hidden])').locator('#t').waitFor({state: 'visible', timeout: 10_000});
        assert.equal(await page.frameLocator('iframe.web:not([hidden])').locator('#t').textContent(), 'mailbox still locked');
        assert.equal(holder.exitCode, null, 'the unrelated store is still locked');
      } finally {holder.stdin.end(); await closed;}
    } finally {await browser.close(); await lab.stop();}
  });

test('mail approval reaches desktop and mobile independently of inventory, and a decision removes it in both',
  {skip, timeout: 90_000}, async () => {
    const lab = await AgentMesh.start('control-mail-', ['alpha', 'beta']);
    const browser = await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM!, ['--no-sandbox']));
    try {
      const desktopContext = await browser.newContext({locale: 'en-US', viewport: {width: 1300, height: 900}});
      const phoneContext = await browser.newContext({locale: 'en-US', viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true});
      const pages = await Promise.all([desktopContext.newPage(), phoneContext.newPage()]);
      const [desktop, phone] = pages as [Page, Page];
      for (const page of pages) {
        const signed = await page.context().request.post(`${lab.mesh.base}/login`, {form: {token: lab.mesh.token()}});
        assert.ok(signed.ok());
        await page.goto(`${lab.mesh.base}/#beta`);
        await page.waitForFunction(() => inventoryObserved && !restoringWorkspace, undefined, {timeout: READY_TIMEOUT_MS});
      }
      await desktop.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true})));
      const holds = await Promise.all(pages.map(holdInventory));
      await desktop.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})));
      try {
        await Promise.all(holds.map(hold => hold.held));
        await desktop.bringToFront();
        assert.ok(await desktop.evaluate(() => meshPageCache?.awaitingControlInventory && meshPageCache.bindings.length > 0),
          'a saved terminal must still be waiting for fresh inventory before consent arrives');
        const id = await lab.send(lab.agents.alpha!, lab.agents.beta!, 'synthetic control approval');
        const request = (await lab.consent()).requests.find(value => value.message_id === id);
        assert.ok(request);
        const dialog = desktop.locator('#dlg-agent-mail-consent[open]');
        await dialog.waitFor({state: 'visible', timeout: 10_000});
        await phone.waitForFunction(() => Number(document.querySelector<HTMLElement>('#btn-menu')!.dataset.badge) > 0);
        await phone.locator('#btn-menu').click();
        await phone.locator('[data-session-filter="decisions"]').click();
        const entry = phone.locator(`[data-mobile-decision="mail"][data-request-id="${request.id}"]`);
        await entry.waitFor({state: 'visible', timeout: 10_000});
        await desktop.bringToFront();
        await dialog.locator('button[value="no"]').click();
        await dialog.waitFor({state: 'hidden', timeout: 10_000});
        await entry.waitFor({state: 'hidden', timeout: 10_000});
        assert.ok(!(await lab.consent()).requests.some(value => value.id === request.id));
      } finally {await Promise.all(holds.map(hold => hold.release()));}
    } finally {await browser.close(); await lab.stop();}
  });

test('the control socket requires owner credentials and origin, and ends on logout-all',
  {skip, timeout: 60_000}, async () => {
    const lab = await AgentMesh.start('control-auth-', ['alpha', 'beta']);
    const browser = await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM!, ['--no-sandbox']));
    try {
      const url = `${lab.mesh.base}/ws/control/events`;
      const refused = async (headers: Record<string, string>) =>
        (await fetch(url, {headers, redirect: 'manual'})).status;
      assert.equal(await refused({Origin: lab.mesh.base}), 401);
      assert.equal(await refused({...lab.agentHeaders(lab.agents.alpha!), Origin: lab.mesh.base}), 401);
      assert.equal(await refused({Cookie: lab.cookie, Origin: 'https://other.invalid'}), 403);
      assert.equal(await refused({Cookie: lab.cookie}), 403);
      // The authorized request reaches the upgrade check; a plain GET cannot subscribe.
      assert.equal(await refused({Cookie: lab.cookie, Origin: lab.mesh.base}), 400);

      const page = await browser.newPage({locale: 'en-US'});
      const signed = await page.context().request.post(`${lab.mesh.base}/login`, {form: {token: lab.mesh.token()}});
      assert.ok(signed.ok());
      const socket = page.waitForEvent('websocket', {predicate: ws => new URL(ws.url()).pathname === '/ws/control/events'});
      await page.goto(`${lab.mesh.base}/`);
      const connected = await socket;
      await page.waitForFunction(() => inventoryObserved && !restoringWorkspace && controlInstance !== null);
      assert.equal(connected.isClosed(), false);
      const inventory = await holdInventory(page);
      try {
        await inventory.held;
        const logout = await fetch(`${lab.mesh.base}/api/logout-all`, {method: 'POST', headers: lab.ownerJson()});
        assert.equal(logout.status, 200);
        await page.waitForURL(url => url.pathname === '/login');
        assert.equal(connected.isClosed(), true);
      } finally {await inventory.release();}
    } finally {await browser.close(); await lab.stop();}
  });
