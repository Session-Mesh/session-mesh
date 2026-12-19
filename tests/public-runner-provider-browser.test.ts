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
            <script>window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG={enabled:true,issuer:'https://login.example.test'};
            window.MESH_PUBLIC_RUNNER_V1_CONFIG=Object.freeze({enabled:true,
              stun:'stun:${width === 390 ? "login" : "other"}.example.test:3478'})</script>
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
          return {ice: value?.rtcConfig?.iceServers ?? [], qr: value?.localQr, scoped: value?.directScopedInventory,
            certificate: value?.browserCertificate instanceof RTCCertificate,
            fingerprintVisible: Boolean(document.querySelector('.public-runner-pin:not([hidden])'))};
        });
        assert.deepEqual(result, {ice: width === 390 ? [{urls: 'stun:login.example.test:3478'}] : [],
          qr, scoped: true, certificate: true, fingerprintVisible: true});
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

test('phone scan survives explicit PKCE login, fills one matching invitation and never connects automatically',
  {skip, timeout: 20000}, async () => {
    const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
    try {
      const page = await browser.newPage({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true});
      const app = 'https://app.example.test';
      const issuer = 'https://login.example.test';
      const redirectUri = app + '/app/callback.html';
      const key = 'A'.repeat(43);
      const requests: string[] = [];
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        requests.push(url.pathname + url.search + (route.request().postData() ?? ''));
        if (url.origin === issuer && url.pathname === '/app-auth/authorize') {
          const state = url.searchParams.get('state');
          const callback = redirectUri + '#code=test&state=' + state + '&iss=' + encodeURIComponent(issuer);
          return route.fulfill({contentType: 'text/html', body: '<script>location.replace(' + JSON.stringify(callback) + ')</script>'});
        }
        if (url.origin === issuer && url.pathname === '/app-auth/token')
          return route.fulfill({headers: {'access-control-allow-origin': app, 'cache-control': 'no-store'},
            json: {access_token: 'fixture', token_type: 'Bearer', expires_in: 300}});
        if (url.origin !== app) return route.abort();
        if (url.pathname.startsWith('/static/')) return route.fulfill({contentType: 'text/javascript',
          body: await readFile(new URL('../static/' + url.pathname.split('/').pop(), import.meta.url))});
        return route.fulfill({contentType: 'text/html', body: `<!doctype html>
          <meta name="mesh-public-runner-app" content="v1">
          ${url.href === redirectUri ? '<script src="/static/public-account-callback-bootstrap.js"></script>' : ''}
          <script>window.MESH_PUBLIC_RUNNER_V1_CONFIG={enabled:true};
          window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG={enabled:true,issuer:"${issuer}",clientId:"mesh-web",redirectUri:"${redirectUri}"}</script>
          <script src="/static/public-runner-provider.js"></script>
          <section class="account-remote"><button id="account-public-sign-in">Sign in</button>
          <button hidden id="account-public-sign-out">Sign out</button><p id="account-public-auth-status"></p></section>
          <script type="module" src="/static/public-account-entry.js"></script>`});
      });
      await page.goto(app + '/app/#mesh-pair-v1=reg.runner.' + key + '.' + key);
      assert.equal(page.url(), app + '/app/');
      await page.locator('#account-public-sign-in').tap();
      await page.locator('#account-public-sign-out').waitFor({timeout: 6000});
      assert.equal(page.url(), redirectUri);
      assert.equal(await page.evaluate(() => JSON.stringify(sessionStorage).includes('mesh-pair-v1')), false);
      const open = (runnerId = 'runner') => page.evaluate(runnerId => {
        void (window as any).MESH_PUBLIC_RUNNER_PAIRING_V1.resolve(
          {registrationId: 'reg', runnerId}, 'A'.repeat(43), new AbortController().signal);
      }, runnerId);
      await open('another-runner');
      assert.equal(await page.locator('dialog textarea').inputValue(), '');
      await page.locator('dialog button').last().click();
      await open();
      assert.equal(await page.locator('dialog textarea').inputValue(), qr);
      assert.equal(await page.locator('.public-runner-pin').isVisible(), false);
      await page.locator('dialog button').last().click();
      await open();
      assert.equal(await page.locator('dialog textarea').inputValue(), '');
      assert.equal(requests.some(r => r.includes(key) || r.includes('selection')), false);
    } finally { await browser.close(); }
  });

test('camera fills a matching invitation only after a click and stops before review', {skip, timeout: 25000}, async () => {
  // Synthetic QR for the reg/runner tuple, with the two zero-valued test fields above.
  const pixels = [
    '#######..####.#....#####.#...####.#######',
    '#.....#.##.#...##.#........#.##...#.....#',
    '#.###.#..#.##.#.#.##..#.#..#....#.#.###.#',
    '#.###.#.#..##..#..#..#.######.###.#.###.#',
    '#.###.#...##..###.#..##..###..#.#.#.###.#',
    '#.....#.###.#..........####.#..##.#.....#',
    '#######.#.#.#.#.#.#.#.#.#.#.#.#.#.#######',
    '.........##.##..#..###....#..............',
    '#####.######.##..#..#..###.#####.#.#.#.#.',
    '#..#.#..##.###.#.####..#....#####.####.##',
    '#....###.##.###.##...#...#.#.#....#.#...#',
    '.#####.#.#.#.#.#.#####..#.##..#..#..##.#.',
    '#.#.#####.#...#.#..#..#....#.#..##..####.',
    '#.#.#....##.#..#.####.#.#..####...##.#..#',
    '###.#######..#####.#.##.##...#.###.##.#..',
    '....#..#....#..#..#..###..###.##.#..#..#.',
    '...#####.#..#..###....#.###.##..##.#.#...',
    '##..##..#.#...#...##.###.#..#..######...#',
    '..#..##...##...#..#.#...#####.#.#####..#.',
    '...##....#..#.###..####.#..#.#..#...##..#',
    '.....####...#.....#.##..#####..#.##..##..',
    '..#....###...#####.#.#.#.#.#..#.##.####.#',
    '##.#.###.#.##.#..#..#.###.##...#..#......',
    '##...#..#..#.#..#.####..#.#.#.#.####.###.',
    '..##.###...##.#..#.......###.#.#.......##',
    '.#.#...##..#.#..#####.##....#########..#.',
    '#..##.#..#..######..#.#....##...#..#.####',
    '##.###...###.#..###.##...##.#.#...##.....',
    '#..#####...#..###.....##..#..##.##..#####',
    '#...#...#.#.#..#..#..#.##...#.....#.#..##',
    '#.##.#####...#.##..###....#........#.##..',
    '#...##.#....####.....###..##...##...#.#..',
    '#.######.#..#..#.#.#....####.#..######...',
    '........###.#.###..########..#..#...#.#.#',
    '#######.##........#..#..#.##..###.#.#.##.',
    '#.....#..#.##.#....#..#.#..###.##...#..#.',
    '#.###.#.#...#..#..#.######.##.#.#####.#.#',
    '#.###.#.#....####..#....#.#...#.......#.#',
    '#.###.#.##.##....##..###.#.####.#.#.#..#.',
    '#.....#.#.##....#.#.###.#.#.#...##.#.#.#.',
    '#######.#.##.##..####.########.###.#.##..',
  ];
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 844}, hasTouch: true});
    await page.route('https://app.example.test/**', route => route.fulfill({contentType: 'text/html',
      body: '<meta name="mesh-public-runner-app" content="v1"><body></body>'}));
    await page.goto('https://app.example.test/app/');
    await page.evaluate(rows => {
      const w = window as any;
      w.MESH_PUBLIC_RUNNER_V1_CONFIG = {enabled: true};
      w.calls = 0;
      const canvas = document.createElement('canvas');
      // Portrait input exercises the 720-pixel downscale before decoding.
      canvas.width = 1080; canvas.height = 1920;
      const cell = 12;
      const left = (canvas.width - rows.length * cell) / 2;
      const top = (canvas.height - rows.length * cell) / 2;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'black';
      rows.forEach((row, y) => [...row].forEach((pixel, x) => {
        if (pixel === '#') ctx.fillRect(left + x * cell, top + y * cell, cell, cell);
      }));
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: async () => {
        w.calls++;
        if (w.calls === 1) throw new DOMException('Denied', 'NotAllowedError');
        w.stream = canvas.captureStream(10);
        if (w.calls === 3) await new Promise(resolve => { w.release = resolve; });
        else w.tick = setInterval(() => ctx.fillRect(left, top, cell, cell), 100);
        return w.stream;
      }});
    }, pixels);
    await page.addScriptTag({path: 'static/public-runner-provider.js'});
    const open = (runnerId: string) => page.evaluate(id => {
      const w = window as any;
      w.pending = w.MESH_PUBLIC_RUNNER_PAIRING_V1.resolve({registrationId: 'reg', runnerId: id},
        'A'.repeat(43), new AbortController().signal);
    }, runnerId);
    await open('runner');
    const scan = page.getByRole('button', {name: 'account.runnerScan', exact: true});
    await scan.waitFor();
    assert.equal(await page.evaluate(() => (window as any).calls), 0);
    await scan.tap();
    await page.locator('[role=alert]').waitFor();
    assert.equal(await page.locator('textarea').isEditable(), true);
    // Permission denial must leave the entire manual verification flow usable.
    await page.locator('textarea').fill(qr);
    await page.getByRole('button', {name: 'account.runnerQrPrepare'}).tap();
    await page.locator('.public-runner-pin').waitFor();
    assert.equal(await page.getByRole('button', {name: 'account.runnerQrContinue'}).isVisible(), true);
    assert.equal(await page.evaluate(() => (window as any).calls), 1);
    await page.getByRole('button', {name: 'common.cancel'}).tap();
    assert.equal(await page.evaluate(() => (window as any).pending), null);
    await open('runner');
    // The expired-approval action listens on the field for a replacement invitation.
    await page.locator('textarea').evaluate(field => {
      field.addEventListener('input', () => { field.dataset.changed = 'yes'; }, {once: true});
    });
    await scan.tap();
    await page.waitForFunction(() => !!document.querySelector('textarea')?.value);
    assert.equal(await page.locator('textarea').getAttribute('data-changed'), 'yes');
    assert.equal(await page.locator('textarea').inputValue(), qr);
    assert.equal(await page.locator('.public-runner-pin').isVisible(), false);
    const stopped = () => page.waitForFunction(() => (window as any).stream.getTracks()[0].readyState === 'ended');
    await stopped();
    const cancel = page.getByRole('button', {name: 'common.cancel'});
    await cancel.tap();
    await page.evaluate(() => clearInterval((window as any).tick));
    await open('runner');
    await scan.tap();
    await cancel.tap();
    await page.evaluate(() => (window as any).release());
    await stopped();
    await open('different');
    await scan.tap();
    await page.locator('[role=alert]').waitFor();
    await stopped();
    assert.equal(await page.locator('textarea').inputValue(), '');
    assert.equal(await page.locator('textarea').isEditable(), true);
  } finally { await browser.close(); }
});
