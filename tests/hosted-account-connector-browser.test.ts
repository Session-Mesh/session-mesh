// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';
import {startMesh} from './mesh-server-lib.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('hosted account connector reaches the Account panel on desktop and phone', {skip}, async () => {
  const mesh = await startMesh('hosted-account-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    for (const width of [1360, 390]) {
      const page = await browser.newPage({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let contextCalls = 0, selections = 0;
      await page.route('**/*', async route => {
        if (route.request().resourceType() !== 'document') return route.continue();
        const response = await route.fetch();
        const html = await response.text();
        assert.match(html, /<\/head>/);
        await route.fulfill({response, body: html.replace('</head>',
          '<meta name="mesh-account-host-module" content="/static/account-host-connector.js"></head>')});
      });
      await page.route(mesh.base + '/session/context', route => {
        contextCalls++;
        assert.equal(route.request().method(), 'POST');
        assert.equal(route.request().headers()['x-id-session-context'], '1');
        assert.equal(route.request().postData(), '{}');
        return route.fulfill({json: {csrf: 'host-csrf'}});
      });
      await page.route(mesh.base + '/discovery', route => {
        assert.equal(route.request().headers()['x-id-csrf'], 'host-csrf');
        return route.fulfill({json: [{registration_id: 'reg-1', runner_id: 'runner-1'}]});
      });
      await page.route(mesh.base + '/coordination/v1/select', route => {
        selections++;
        assert.equal(route.request().headers()['x-id-csrf'], 'host-csrf');
        assert.deepEqual(route.request().postDataJSON(), {registration_id: 'reg-1', runner_id: 'runner-1'});
        return route.fulfill({status: 201, json: {id: 'a'.repeat(43)}});
      });
      await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
      if (width === 390) await page.locator('#btn-menu').tap();
      if (width === 390) await page.locator('#btn-account').tap();
      else await page.locator('#btn-account').click();
      const card = page.locator('#account-remote-discovery');
      await card.getByText('runner-1').waitFor({state: 'visible', timeout: 5000}).catch(async error => {
        throw new Error(`${error}; debug=${JSON.stringify({url: page.url(), contextCalls,
          marker: await page.locator('meta[name="mesh-account-host-module"]').count(),
          card: await card.innerText(), status: await page.locator('#transport-status').innerText(), errors})}`);
      });
      assert.equal(contextCalls, 1);
      assert.notEqual(await page.locator('#transport-status').getAttribute('data-state'), 'connected',
        'session restoration must not claim a connected terminal');
      await card.getByRole('button', {name: 'Connect runner runner-1'}).click();
      await card.getByText('Connection requested. Waiting for the runner.').waitFor();
      assert.equal(selections, 1);
      if (width === 1360) {
        await Promise.all([page.waitForNavigation(), page.evaluate(() =>
          window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})))]);
        await page.locator('#btn-account').click();
        await card.getByText('runner-1').waitFor({state: 'visible'});
        assert.equal(contextCalls, 2, 'restored page must request a fresh account context');
      }
      await page.evaluate(() => window.dispatchEvent(new Event('mesh-login-ended')));
      assert.equal(await card.isHidden(), true);
      await page.close();
    }
  } finally {
    await browser?.close();
    await mesh.stop();
  }
});

test('a page hidden during context restoration cannot publish a stale Account capability', {skip}, async () => {
  const mesh = await startMesh('hosted-account-hidden-');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    const page = await browser.newPage({locale: 'en-US'});
    await page.route('**/*', async route => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      await route.fulfill({response, body: (await response.text()).replace('</head>',
        '<meta name="mesh-account-host-module" content="/static/account-host-connector.js"></head>')});
    });
    let releaseFirst = () => {};
    const held = new Promise<void>(resolve => { releaseFirst = resolve; });
    let contexts = 0, discoveries = 0;
    await page.route(mesh.base + '/session/context', async route => {
      contexts++;
      if (contexts === 1) await held;
      try { await route.fulfill({json: {csrf: 'host-csrf'}}); }
      catch { /* The first request may have been aborted by pagehide. */ }
    });
    await page.route(mesh.base + '/discovery', route => {
      discoveries++;
      return route.fulfill({json: [{registration_id: 'reg-1', runner_id: 'runner-1'}]});
    });
    await page.goto(mesh.base + '/login?token=' + encodeURIComponent(mesh.token()));
    await Promise.all([page.waitForRequest(mesh.base + '/session/context'), page.locator('#btn-account').click()]);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true})));
    releaseFirst();
    await page.locator('#transport-unavailable').waitFor({state: 'visible'});
    assert.equal(discoveries, 0);
    await Promise.all([page.waitForNavigation(), page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})))]);
    await page.locator('#btn-account').click();
    await page.locator('#account-remote-discovery').getByText('runner-1').waitFor({state: 'visible'});
    assert.equal(contexts, 2);
    assert.equal(discoveries, 1);
  } finally {
    await browser?.close();
    await mesh.stop();
  }
});
