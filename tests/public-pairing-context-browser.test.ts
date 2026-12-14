// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('pairing account lookup uses bearer and exact app Origin on desktop and phone', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {createPublicAccountBearerFetch} from './static/public-account-bearer.ts';
    export {readPublicPairingAccount} from './static/public-pairing-context.ts';
  `, resolveDir: process.cwd(), sourcefile: 'pairing-context-entry.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'PairingContext', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      const requests: {method: string; path: string; origin: string | undefined; bearer: string | undefined;
        body: string | null; cookie: string | undefined}[] = [];
      try {
        await page.route('https://app.example:46203/', route => route.fulfill({status: 200,
          contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">'}));
        await page.route('https://login.example/**', async route => {
          const request = route.request();
          if (request.method() === 'OPTIONS') {
            await route.fulfill({status: 204, headers: {
              'Access-Control-Allow-Origin': 'https://app.example:46203',
              'Access-Control-Allow-Methods': 'POST',
              'Access-Control-Allow-Headers': 'authorization,content-type,accept',
            }});
            return;
          }
          const headers = request.headers();
          requests.push({method: request.method(), path: new URL(request.url()).pathname,
            origin: headers.origin, bearer: headers.authorization, body: request.postData(), cookie: headers.cookie});
          await route.fulfill({status: 200, contentType: 'application/json', headers: {
            'Access-Control-Allow-Origin': 'https://app.example:46203', 'Cache-Control': 'no-store'},
            body: JSON.stringify({pairing_account_id: 'A'.repeat(43)})});
        });
        await page.goto('https://app.example:46203/');
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const found = await page.evaluate(async () => {
          const api = (window as any).PairingContext;
          const fetcher = api.createPublicAccountBearerFetch('https://login.example',
            () => ({accessToken: 'test-token', expiresAt: Date.now() + 60_000}));
          return api.readPublicPairingAccount(fetcher, {registrationId: 'reg', runnerId: 'runner'},
            new AbortController().signal);
        });
        assert.equal(found, 'A'.repeat(43));
        assert.deepEqual(requests, [{method: 'POST', path: '/coordination/v1/pairing-context',
          origin: 'https://app.example:46203', bearer: 'Bearer test-token',
          body: JSON.stringify({registration_id: 'reg', runner_id: 'runner'}), cookie: undefined}]);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
