// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('Account explains invitation sign-in on desktop and phone only when enabled and signed out', {skip}, async () => {
  const [html, css, entry] = await Promise.all(['index.html', 'style.css', 'public-account-entry.js']
    .map(name => readFile(new URL(`../static/${name}`, import.meta.url))));
  const server = createServer((request, response) => {
    if (request.url === '/') { response.writeHead(200, {'Content-Type': 'text/html'}); response.end(html); return; }
    if (request.url === '/static/style.css') { response.writeHead(200, {'Content-Type': 'text/css'}); response.end(css); return; }
    if (request.url === '/static/public-account-entry.js') {
      response.writeHead(200, {'Content-Type': 'text/javascript'}); response.end(entry); return;
    }
    if (request.url?.endsWith('.js')) { response.writeHead(200, {'Content-Type': 'text/javascript'}); response.end(''); return; }
    response.writeHead(404); response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/`;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    for (const width of [1360, 390]) {
      const page = await browser.newPage({locale: 'en-US', viewport: {width, height: 844},
        isMobile: width === 390, hasTouch: width === 390});
      try {
        await page.goto(base);
        await page.evaluate(() => { document.querySelector<HTMLElement>('#account')!.hidden = false; });
        assert.equal(await page.locator('.account-invitation-guide').isVisible(), false);
        assert.equal(await page.locator('.account-remote-placeholder').first().isVisible(), true);
        await page.addInitScript(() => {
          (window as Window & {MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: unknown}).MESH_PUBLIC_ACCOUNT_AUTH_CONFIG = {
            enabled: true, issuer: 'https://identity.example.test', clientId: 'mesh-web',
            redirectUri: 'https://app.example.test/app/callback.html',
          };
        });
        await page.reload();
        await page.evaluate(() => { document.querySelector<HTMLElement>('#account')!.hidden = false; });
        await page.locator('body.public-account-auth-enabled').waitFor();
        const guide = page.locator('.account-invitation-guide');
        assert.equal(await guide.isVisible(), true);
        assert.equal(await guide.locator('li').count(), 4);
        assert.equal(await page.getByRole('button', {name: 'Sign in to Mesh'}).isVisible(), true);
        assert.equal(await page.locator('.account-remote-placeholder').first().isVisible(), false);
        assert.equal(await guide.evaluate(element => element.scrollWidth <= element.clientWidth), true,
          'the guide fits the Account card at this viewport');
        await page.evaluate(() => { document.querySelector<HTMLButtonElement>('#account-public-sign-out')!.hidden = false; });
        assert.equal(await guide.isVisible(), false, 'signed-in state hides the onboarding guide');
        await page.evaluate(() => history.replaceState(null, '', '#sign-in-expired'));
        await page.reload();
        await page.evaluate(() => { document.querySelector<HTMLElement>('#account')!.hidden = false; });
        await page.locator('#account-public-auth-status[data-i18n="account.authExpired"]').waitFor({state: 'attached', timeout: 3000});
        assert.equal(await guide.isVisible(), false, 'returning users do not need a new invitation');
        assert.equal(await page.locator('#account-public-sign-in').isVisible(), true);
      } finally { await page.close(); }
    }
  } finally {
    await browser?.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
