// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const qr = JSON.stringify({version: 1, runner_public_key: 'A'.repeat(42) + 'A',
  pairing_challenge: 'A'.repeat(42) + 'A'});

test('real document config opens local QR and certificate flow on desktop and phone', {skip}, async () => {
  const bundle = await readFile(new URL('../static/public-runner-provider.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.route('https://app.example.test/**', route => {
          const path = new URL(route.request().url()).pathname;
          if (path === '/static/public-runner-provider.js') return route.fulfill({status: 200,
            contentType: 'text/javascript', body: bundle});
          return route.fulfill({status: 200, contentType: 'text/html', body: `<!doctype html>
            <meta name="mesh-public-runner-app" content="v1">
            <script>window.MESH_PUBLIC_RUNNER_V1_CONFIG=Object.freeze({enabled:true})</script>
            <script src="/static/public-runner-provider.js"></script>`});
        });
        await page.goto('https://app.example.test/');
        assert.equal(await page.evaluate(() => Boolean((window as any).MESH_PUBLIC_RUNNER_PAIRING_V1)), true);
        await page.evaluate(() => {
          const bridge = (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1;
          (window as any).pairingResult = bridge.resolve({registrationId: 'reg', runnerId: 'runner'},
            new AbortController().signal);
        });
        await page.locator('.public-runner-pairing textarea').fill('{bad');
        await page.getByRole('button', {name: 'account.runnerQrPrepare'}).click();
        assert.equal(await page.locator('.public-runner-pairing [role=alert]').isVisible(), true);
        await page.locator('.public-runner-pairing textarea').fill(qr);
        await page.getByRole('button', {name: 'account.runnerQrPrepare'}).click();
        await page.locator('.public-runner-pin').waitFor({state: 'visible'});
        assert.match((await page.locator('.public-runner-pin').textContent()) ?? '',
          /(?:[0-9A-F]{2}:){31}[0-9A-F]{2}/);
        await page.getByRole('button', {name: 'account.runnerQrContinue'}).click();
        const result = await page.evaluate(async () => {
          const value = await (window as any).pairingResult;
          return {qr: value?.localQr, scoped: value?.directScopedInventory,
            certificate: value?.browserCertificate instanceof RTCCertificate,
            dialogGone: !document.querySelector('.public-runner-pairing')};
        });
        assert.deepEqual(result, {qr, scoped: true, certificate: true, dialogGone: true});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});

test('without an explicit document marker the provider stays off', {skip}, async () => {
  const bundle = await readFile(new URL('../static/public-runner-provider.js', import.meta.url), 'utf8');
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage();
    await page.route('https://app.example.test/**', route => route.fulfill({status: 200,
      contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">'}));
    await page.goto('https://app.example.test/');
    await page.addScriptTag({content: 'window.MESH_PUBLIC_RUNNER_V1_CONFIG={enabled:true};'});
    await page.addScriptTag({content: bundle});
    assert.equal(await page.evaluate(() => (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1), undefined);
  } finally { await browser.close(); }
});
