// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chromium} from 'playwright-core';
import {startMesh} from './mesh-server-lib.ts';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const executable = process.env.MESH_CHROMIUM;
declare const inventoryLoaded: boolean;
declare function refresh(): Promise<void>;
declare const MeshI18n: {locale(): string; serverMessage(message: string): string};
test('the owner sees the translated recovery warning on desktop and phone', {skip: !executable}, async t => {
  const mesh = await startMesh('carry-notice-');
  t.after(() => mesh.stop());
  const browser = await chromium.launch(chromiumLaunchOptions(executable!, ['--no-sandbox', '--mute-audio']));
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({locale: 'fr', viewport: {width, height: 850}, serviceWorkers: 'block'});
      try {
        const page = await context.newPage();
        // The synthetic request below is delivered by the legacy inventory protocol.
        await page.routeWebSocket('**/ws/control/events', socket => socket.close());
        await context.route('**/api/session-actions/*/claim', route => route.fulfill({json: {claim_nonce: 'a'.repeat(32)}}));
        await context.route('**/api/session-actions/*/decision', route => route.fulfill({json: {request: {
          state: 'completed', result: {notice: 'An older target copy was retained for recovery. It may receive late writes; review it before cleanup.'}
        }}}));
        // The request is in the page's own listing as well: a request that left the listing while its
        // dialog is open counts as withdrawn, and the dialog closes (a poll would otherwise close it).
        const request = {id: `mock-${width}`, action: 'switch_account', state: 'pending',
          source: {id: 'example'}, account: 'work', from_account: 'default', preset: 'codex', model: null};
        // A dialog opened before the French catalog loads correctly rejects its changed text.
        let listed = false;
        await page.route('**/api/sessions*', async route => {
          try {
            const response = await route.fetch();
            const body = await response.json();
            await route.fulfill({response, json: {...body, ...(listed ? {sessionRequests: [request]} : {})}});
          } catch { await route.continue().catch(() => {}); }
        });
        await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
        await page.goto(`${mesh.base}/`);
        await page.waitForFunction(() => typeof refresh === 'function' && inventoryLoaded && MeshI18n.locale().startsWith('fr'));
        await page.waitForFunction(() => MeshI18n.serverMessage('An older target copy was retained for recovery. It may receive late writes; review it before cleanup.').startsWith('Une ancienne'));
        await page.bringToFront();
        await page.waitForFunction(() => document.visibilityState === 'visible' && document.hasFocus());
        await page.locator('#lang-select option[value="fr"]').waitFor({state: 'attached'});
        listed = true;
        // Use the serialized inventory poller. Injecting the request directly can race
        // an older empty listing, which permanently withdraws the open request.
        await page.evaluate(() => refresh());
        if (width <= 760) {
          await page.locator('#btn-menu').click();
          await page.locator('[data-session-filter="decisions"]').click();
          await page.locator('[data-mobile-decision="session"]').click();
        }
        await page.locator('#dlg-session-request[open]').waitFor();
        await page.locator('#dlg-session-request button[value="yes"]').click();
        const flash = page.locator('#flash');
        await flash.waitFor({state: 'visible'});
        assert.match(await flash.innerText(), /ancienne copie.*conservée/i);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
});
