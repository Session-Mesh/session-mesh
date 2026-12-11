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
