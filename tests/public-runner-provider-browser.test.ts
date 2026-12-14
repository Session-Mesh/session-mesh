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
  const stylesheet = await readFile(new URL('../static/style.css', import.meta.url), 'utf8');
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
          if (path === '/static/style.css') return route.fulfill({status: 200,
            contentType: 'text/css', body: stylesheet});
          return route.fulfill({status: 200, contentType: 'text/html', body: `<!doctype html>
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <meta name="mesh-public-runner-app" content="v1">
            <link rel="stylesheet" href="/static/style.css">
            <script>window.MESH_PUBLIC_RUNNER_V1_CONFIG=Object.freeze({enabled:true})</script>
            <script src="/static/public-runner-provider.js"></script>`});
        });
        await page.goto('https://app.example.test/');
        assert.equal(await page.evaluate(() => Boolean((window as any).MESH_PUBLIC_RUNNER_PAIRING_V1)), true);
        await page.evaluate(() => {
          const bridge = (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1;
          (window as any).pairingResult = bridge.resolve({registrationId: 'reg', runnerId: 'runner'},
            'A'.repeat(43), new AbortController().signal);
        });
        await page.locator('.public-runner-pairing textarea').fill('{bad');
        await page.getByRole('button', {name: 'account.runnerQrPrepare'}).click();
        assert.equal(await page.locator('.public-runner-pairing [role=alert]').isVisible(), true);
        await page.locator('.public-runner-pairing textarea').fill(qr);
        await page.getByRole('button', {name: 'account.runnerQrPrepare'}).click();
        assert.equal(await page.locator('.public-runner-pairing textarea').isDisabled(), true,
          'the captured QR is frozen before certificate preparation completes');
        await page.locator('.public-runner-pin').waitFor({state: 'visible'});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false,
          'fingerprint remains inside the phone viewport while visible');
        const firstPin = (await page.locator('.public-runner-pin').textContent()) ?? '';
        assert.match(firstPin,
          /(?:[0-9A-F]{2}:){31}[0-9A-F]{2}/);
        await page.getByRole('button', {name: 'account.runnerQrContinue'}).click();
        const result = await page.evaluate(async () => {
          const value = await (window as any).pairingResult;
          return {qr: value?.localQr, scoped: value?.directScopedInventory,
            certificate: value?.browserCertificate instanceof RTCCertificate,
            fingerprintVisible: Boolean(document.querySelector('.public-runner-pin:not([hidden])'))};
        });
        assert.deepEqual(result, {qr, scoped: true, certificate: true, fingerprintVisible: true});
        await page.getByRole('button', {name: 'common.close'}).click();
        const pins: string[] = [];
        for (const [account, runnerId] of [['A'.repeat(43), 'runner'], ['A'.repeat(42) + 'E', 'runner'],
          ['A'.repeat(43), 'other-runner']]) {
          await page.evaluate(({account, runnerId}) => {
            const bridge = (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1;
            (window as any).pairingResult = bridge.resolve({registrationId: 'reg', runnerId},
              account, new AbortController().signal);
          }, {account, runnerId});
          await page.locator('.public-runner-pairing textarea').fill(qr);
          await page.getByRole('button', {name: 'account.runnerQrPrepare'}).click();
          await page.locator('.public-runner-pin').waitFor({state: 'visible'});
          pins.push((await page.locator('.public-runner-pin').textContent()) ?? '');
          await page.getByRole('button', {name: 'account.runnerQrContinue'}).click();
          await page.evaluate(async () => { await (window as any).pairingResult; });
          await page.getByRole('button', {name: 'common.close'}).click();
        }
        assert.equal(pins[0], firstPin, 'same account and runner keeps its certificate');
        assert.notEqual(pins[1], firstPin, 'another account gets a distinct certificate');
        assert.notEqual(pins[2], firstPin, 'another runner gets a distinct certificate');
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
