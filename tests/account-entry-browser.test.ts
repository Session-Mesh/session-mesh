// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {chromium, type Page} from 'playwright-core';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';
import {startMesh} from './mesh-server-lib.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const revision = 'a'.repeat(64);
const contextRevision = 'b'.repeat(64);
declare function observeBackendAccountConfig(config: unknown): void;
declare function disposeBackendAccountSettings(): void;
declare function localMeshEffectsAllowed(): boolean;
declare const meshContext: unknown;
declare const meshTransportOpen: boolean;
declare const meshStopped: boolean;
declare const MeshI18n: {loaded: boolean};

async function localProfilesFixture(page: Page, base: string): Promise<string[]> {
  const requests: string[] = [];
  await page.route(base + '/api/accounts/**', async route => {
    const url = new URL(route.request().url());
    requests.push(route.request().method() + ' ' + url.pathname);
    if (url.pathname === '/api/accounts/profiles') {
      await route.fulfill({json: {version: 1, ok: true, http_status: 200, data: {
        configured: true, registry_revision: revision, profiles: [{
          backend: 'claude', id: 'work', context_revision: contextRevision, label: 'Work',
          enabled: true, switch_qualified: false,
        }],
      }}});
    } else if (url.pathname === '/api/accounts/consent') {
      await route.fulfill({json: {version: 1, ok: true, http_status: 200, data: {
        version: 1, revision: 0, global: 'ask', pairs: [],
      }}});
    } else {
      await route.fulfill({status: 404, json: {version: 1, ok: false, http_status: 404, code: 'profiles-unconfigured'}});
    }
  });
  return requests;
}

async function hostedAccountModule(page: Page, base: string, marker: string, moduleSource?: string): Promise<void> {
  await page.route(base + '/login**', async route => {
    const response = await route.fetch();
    const html = await response.text();
    await route.fulfill({response, body: html.replace('</head>',
      `<meta name="mesh-account-host-module" content="${marker}"></head>`)});
  });
  if (moduleSource !== undefined) await page.route(base + marker, route => route.fulfill({
    status: 200, contentType: 'text/javascript', body: moduleSource,
  }));
}

test('Account entry keeps local use and links to discovered local profiles on desktop and phone', {skip}, async () => {
  const mesh = await startMesh('account-entry-');
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const desktop = await browser.newPage({locale: 'en-US', viewport: {width: 1360, height: 900}});
    const desktopRequests = await localProfilesFixture(desktop, mesh.base);
    const desktopRemoteRequests: string[] = [];
    desktop.on('request', request => {
      const requestPath = new URL(request.url()).pathname;
      if (['/api/remote-account', '/api/remote-runners', '/api/runners', '/api/devices', '/api/signup']
        .some(prefix => requestPath.startsWith(prefix))) desktopRemoteRequests.push(requestPath);
    });
    await desktop.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await desktop.waitForFunction(() => meshContext !== null && meshTransportOpen && !meshStopped && MeshI18n.loaded,
      undefined, {timeout: READY_TIMEOUT_MS});
    // Reset server-discovered settings to cover the page's no-capability state before simulating
    // the same capability observation that makes the existing local profile panel available.
    const desktopUnavailable = await desktop.evaluate(() => {
      disposeBackendAccountSettings();
      return {shortcutHidden: (document.querySelector('#account-profile-card') as HTMLElement).hidden,
        existingEntryHidden: (document.querySelector('#btn-accounts') as HTMLElement).hidden};
    });
    assert.deepEqual(desktopUnavailable, {shortcutHidden: true, existingEntryHidden: true},
      'remote/local account controls start hidden without a local account-settings capability');
    await desktop.locator('#btn-account').click();
    assert.equal(await desktop.locator('#account button[disabled]').count(), 1);
    assert.deepEqual(desktopRequests, [], 'without the local capability, Account makes no profiles request');
    assert.deepEqual(desktopRemoteRequests, [], 'Account navigation makes no remote account or runner request');
    const desktopCapability = await desktop.evaluate(() => {
      observeBackendAccountConfig({capabilities: {account_settings: true}});
      return {allowed: localMeshEffectsAllowed(),
        hidden: (document.querySelector('#account-profile-card') as HTMLElement).hidden};
    });
    assert.deepEqual(desktopCapability, {allowed: true, hidden: false});
    assert.equal(await desktop.locator('#account-profiles').isVisible(), true,
      'the Account page exposes the existing local profile panel when the capability is reported');

    await desktop.locator('#btn-account').click();
    const account = desktop.locator('#account');
    await account.waitFor({state: 'visible'});
    assert.match(await account.innerText(), /Local workspace/);
    assert.match(await account.innerText(), /Account sign-in is not required for local use/);
    assert.match(await account.innerText(), /Remote account signup, runner registration, and remote connections are not available/);
    assert.equal(await account.locator('button[disabled]').count(), 1);
    assert.ok(await desktop.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.MESH_ACCOUNT_SCREENSHOT_DIR) {
      await fs.mkdir(process.env.MESH_ACCOUNT_SCREENSHOT_DIR, {recursive: true});
      await desktop.screenshot({path: path.join(process.env.MESH_ACCOUNT_SCREENSHOT_DIR, 'account-desktop.png'), fullPage: true});
    }
    await desktop.locator('#account-profiles').click();
    const desktopPanel = desktop.locator('dialog.backend-account-panel');
    await desktopPanel.waitFor({state: 'visible'});
    await desktopPanel.getByText('Work (Claude · work)').waitFor({state: 'visible'});
    assert.match(await desktopPanel.innerText(), /Work \(Claude · work\)/);
    assert.deepEqual(desktopRequests, ['GET /api/accounts/profiles', 'GET /api/accounts/consent']);
    assert.deepEqual(desktopRemoteRequests, [], 'opening local profiles makes no remote account or runner request');

    const phone = await browser.newPage({locale: 'en-US', viewport: {width: 390, height: 844},
      isMobile: true, hasTouch: true, deviceScaleFactor: 2});
    const phoneRequests = await localProfilesFixture(phone, mesh.base);
    const phoneRemoteRequests: string[] = [];
    phone.on('request', request => {
      const requestPath = new URL(request.url()).pathname;
      if (['/api/remote-account', '/api/remote-runners', '/api/runners', '/api/devices', '/api/signup']
        .some(prefix => requestPath.startsWith(prefix))) phoneRemoteRequests.push(requestPath);
    });
    await phone.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await phone.waitForFunction(() => meshContext !== null && meshTransportOpen && !meshStopped && MeshI18n.loaded,
      undefined, {timeout: READY_TIMEOUT_MS});
    const phoneUnavailable = await phone.evaluate(() => {
      disposeBackendAccountSettings();
      return {shortcutHidden: (document.querySelector('#account-profile-card') as HTMLElement).hidden,
        existingEntryHidden: (document.querySelector('#btn-accounts') as HTMLElement).hidden};
    });
    assert.deepEqual(phoneUnavailable, {shortcutHidden: true, existingEntryHidden: true});
    assert.deepEqual(phoneRequests, []);
    assert.deepEqual(phoneRemoteRequests, []);
    const phoneCapability = await phone.evaluate(() => {
      observeBackendAccountConfig({capabilities: {account_settings: true}});
      return {allowed: localMeshEffectsAllowed(),
        hidden: (document.querySelector('#account-profile-card') as HTMLElement).hidden};
    });
    assert.deepEqual(phoneCapability, {allowed: true, hidden: false});
    await phone.locator('#btn-menu').tap();
    await phone.locator('#btn-account').tap();
    await phone.locator('#account').waitFor({state: 'visible'});
    await phone.waitForFunction(() => !document.body.classList.contains('drawer')
      && (document.querySelector('#side') as HTMLElement).getBoundingClientRect().right <= 0);
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await phone.locator('#account button[disabled]').count(), 1);
    if (process.env.MESH_ACCOUNT_SCREENSHOT_DIR)
      await phone.screenshot({path: path.join(process.env.MESH_ACCOUNT_SCREENSHOT_DIR, 'account-mobile.png'),
        fullPage: true, animations: 'disabled'});
    await phone.locator('#account-profiles').tap();
    const phonePanel = phone.locator('dialog.backend-account-panel');
    await phonePanel.waitFor({state: 'visible'});
    await phonePanel.getByText('Work (Claude · work)').waitFor({state: 'visible'});
    assert.match(await phonePanel.innerText(), /Work \(Claude · work\)/);
    assert.deepEqual(phoneRequests, ['GET /api/accounts/profiles', 'GET /api/accounts/consent']);
    assert.deepEqual(phoneRemoteRequests, []);
  } finally {
    await browser.close();
    await mesh.stop();
  }
});

test('hosted account module is lazy and never falls back to local polling on desktop and phone', {skip}, async () => {
  const mesh = await startMesh('hosted-account-entry-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    const desktop = await browser.newPage({locale: 'en-US', viewport: {width: 1360, height: 900}});
    const desktopRequests: string[] = [];
    desktop.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === mesh.base && (/^\/api\//.test(url.pathname) || url.pathname === '/ws'))
        desktopRequests.push(request.method() + ' ' + url.pathname);
    });
    const modulePath = '/static/account-host-test.js';
    await hostedAccountModule(desktop, mesh.base, modulePath,
      'export async function start({MeshUI, dispatchReady}) { globalThis.hostStarted = typeof MeshUI.start === "function"; dispatchReady(); }');
    await desktop.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await desktop.locator('#btn-account').click();
    await desktop.waitForFunction(() => globalThis.hostStarted === true
      && !document.querySelector('#transport-status')?.hidden);
    assert.equal(await desktop.locator('#transport-status').getAttribute('data-state'), 'connected');
    assert.equal(await desktop.locator('[popovertarget="logout-pop"]').isHidden(), true);
    assert.deepEqual(desktopRequests, [], 'host module startup never starts local listing or polling');

    const phone = await browser.newPage({locale: 'en-US', viewport: {width: 390, height: 844},
      isMobile: true, hasTouch: true, deviceScaleFactor: 2});
    const phoneRequests: string[] = [];
    phone.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === mesh.base && (/^\/api\//.test(url.pathname) || url.pathname === '/ws'))
        phoneRequests.push(request.method() + ' ' + url.pathname);
    });
    await hostedAccountModule(phone, mesh.base, '/static/account-host-missing.js');
    await phone.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await phone.locator('#btn-menu').tap();
    await phone.locator('#btn-account').tap();
    await phone.locator('#transport-unavailable').waitFor({state: 'visible'});
    assert.deepEqual(phoneRequests, [], 'module import failure never falls back to local polling');

    const retry = await browser.newPage({locale: 'en-US', viewport: {width: 390, height: 844},
      isMobile: true, hasTouch: true, deviceScaleFactor: 2});
    await hostedAccountModule(retry, mesh.base, '/static/account-host-retry.js',
      'let attempts = 0; export async function start() { attempts++; globalThis.hostAttempts = attempts; if (attempts === 1) throw Error("temporary"); }');
    await retry.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await retry.locator('#btn-menu').tap();
    await retry.locator('#btn-account').tap();
    await retry.locator('#transport-unavailable').waitFor({state: 'visible'});
    await retry.locator('#btn-menu').tap();
    await retry.locator('#btn-account').tap();
    await retry.waitForFunction(() => globalThis.hostAttempts === 2
      && document.querySelector('#transport-unavailable')?.hidden === true);
    assert.equal(await retry.locator('#transport-unavailable').isHidden(), true);
    assert.equal(await retry.locator('#transport-status').isHidden(), true);

    const importRetry = await browser.newPage({locale: 'en-US', viewport: {width: 390, height: 844},
      isMobile: true, hasTouch: true, deviceScaleFactor: 2});
    const retryPath = '/static/account-host-import-retry.js';
    const moduleRequests: string[] = [];
    await hostedAccountModule(importRetry, mesh.base, retryPath);
    await importRetry.route(mesh.base + retryPath + '**', async route => {
      moduleRequests.push(route.request().url());
      if (moduleRequests.length === 1) {
        await route.fulfill({status: 503, contentType: 'text/javascript', body: 'temporarily unavailable'});
        return;
      }
      await route.fulfill({status: 200, contentType: 'text/javascript', body:
        'globalThis.hostModuleEvaluations = (globalThis.hostModuleEvaluations || 0) + 1; ' +
        'export async function start({dispatchReady}) { ' +
        'globalThis.hostStarts = (globalThis.hostStarts || 0) + 1; dispatchReady(); }'});
    });
    await importRetry.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await importRetry.locator('#btn-menu').tap();
    await importRetry.locator('#btn-account').tap();
    await importRetry.locator('#transport-unavailable').waitFor({state: 'visible'});
    assert.equal(moduleRequests.length, 1, 'the first module fetch failed with 503');
    await importRetry.locator('#btn-menu').tap();
    await importRetry.locator('#btn-account').tap();
    await importRetry.waitForFunction(() => globalThis.hostModuleEvaluations === 1 && globalThis.hostStarts === 1
      && document.querySelector('#transport-unavailable')?.hidden === true);
    assert.equal(new URL(moduleRequests[0]!).search, '');
    assert.equal(new URL(moduleRequests[1]!).search, '?mesh-account-retry=1');
    await importRetry.evaluate(() => document.getElementById('btn-account')?.dispatchEvent(
      new MouseEvent('click', {bubbles: true})));
    await importRetry.waitForFunction(() => document.querySelector('#transport-unavailable')?.hidden === true);
    assert.equal(moduleRequests.length, 2, 'successful module load is reused on later Account opens');
    assert.equal(await importRetry.evaluate(() => (globalThis as any).hostModuleEvaluations), 1,
      'the successful module instance evaluates once');
    assert.equal(await importRetry.evaluate(() => (globalThis as any).hostStarts), 1,
      'the hosted module starts once');
    await importRetry.close();
  } finally {
    await browser?.close();
    await mesh.stop();
  }
});

test('public runner document defers local Mesh startup on desktop and phone', {skip}, async () => {
  const mesh = await startMesh('public-runner-entry-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    for (const width of [1360, 390]) {
      const page = await browser.newPage({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      const requests: string[] = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith('/api/') || path.startsWith('/ws/')) requests.push(path);
      });
      await page.route(mesh.base + '/login**', async route => {
        const response = await route.fetch();
        await route.fulfill({response, body: (await response.text()).replace('</head>',
          '<meta name="mesh-public-runner-app" content="v1"></head>')});
      });
      await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
      await page.waitForFunction(() => typeof MeshUI?.start === 'function');
      assert.equal(await page.evaluate(() => meshContext), null);
      assert.equal(await page.locator('#account').isVisible(), true, 'open the account view before a remote terminal exists');
      assert.equal(await page.locator('#btn-account').getAttribute('aria-pressed'), 'true');
      for (const state of ["failed", "connected"]) {
        await page.evaluate(state => {
          window.dispatchEvent(new CustomEvent("mesh-runner-follow-state", {detail: {state}}));
        }, state);
        assert.equal(await page.locator("#account").isVisible(), state === "failed");
      }
      assert.deepEqual(requests, [], 'the account document cannot start a local listing or socket');
      assert.equal(await page.locator('[popovertarget="logout-pop"]').isHidden(), true);
      await page.close();
    }
  } finally {await browser?.close(); await mesh.stop();}
});
