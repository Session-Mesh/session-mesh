// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

test('Chrome desktop and phone send exact bearer signaling without cookies or pin', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {createPublicAccountBearerFetch} from './static/public-account-bearer.ts';
    export {createPublicRunnerSignaling} from './static/public-runner-signaling-v1.ts';
  `, resolveDir: process.cwd(), sourcefile: 'public-runner-signaling-browser.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'BearerSignalTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      const calls: Array<{method: string; path: string; auth: string | undefined; cookie: string | undefined;
        origin: string | undefined; body: string}> = [];
      try {
        await page.route('https://app.example/**', route => route.fulfill({status: 200,
          contentType: 'text/html', body: '<!doctype html><title>Account test</title>'}));
        await page.route('https://issuer.example/**', async route => {
          const request = route.request();
          const headers = request.headers();
          const responseHeaders = {'Access-Control-Allow-Origin': 'https://app.example',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'authorization,content-type,accept',
            'Content-Type': 'application/json'};
          if (request.method() === 'OPTIONS') {
            await route.fulfill({status: 204, headers: responseHeaders}); return;
          }
          const path = new URL(request.url()).pathname;
          calls.push({method: request.method(), path, auth: headers.authorization,
            cookie: headers.cookie, origin: headers.origin, body: request.postData() ?? ''});
          if (path === '/coordination/v1/submit')
            await route.fulfill({status: 200, headers: responseHeaders, body: '{"status":"accepted"}'});
          else if (path === '/coordination/v1/receive')
            await route.fulfill({status: 200, headers: responseHeaders,
              body: '[{"sequence":0,"message":{"version":1,"kind":"end"}}]'});
          else await route.fulfill({status: 404, headers: responseHeaders, body: '{}'});
        });
        await page.goto('https://app.example/app');
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const result = await page.evaluate(async () => {
          const api = (window as typeof window & {BearerSignalTest: any}).BearerSignalTest;
          const fetcher = api.createPublicAccountBearerFetch('https://issuer.example',
            () => ({accessToken: 'test-token', expiresAt: Date.now() + 60_000}));
          const signal = api.createPublicRunnerSignaling(fetcher,
            {id: 'A'.repeat(43), registrationId: 'reg', runnerId: 'run'});
          const abort = new AbortController().signal;
          await signal.submit(0, {version: 1, kind: 'end'}, abort);
          const events = await signal.receive(-1, abort);
          let wrongRouteRefused = false, expiredRefused = false;
          let statusRefused = 0;
          try { await fetcher('/coordination/v1/runner-pin', {method: 'POST'}); }
          catch { wrongRouteRefused = true; }
          try {
            const expired = api.createPublicAccountBearerFetch('https://issuer.example',
              () => ({accessToken: 'stale', expiresAt: Date.now() - 1}));
            await api.createPublicRunnerSignaling(expired,
              {id: 'A'.repeat(43), registrationId: 'reg', runnerId: 'run'}).receive(-1, abort);
          } catch { expiredRefused = true; }
          for (const status of [400, 403, 429, 503]) {
            const denied = api.createPublicRunnerSignaling(async () =>
              new Response('{"status":"accepted"}', {status}),
            {id: 'A'.repeat(43), registrationId: 'reg', runnerId: 'run'});
            try { await denied.submit(0, {version: 1, kind: 'end'}, abort); }
            catch { statusRefused++; }
            try { await denied.receive(-1, abort); }
            catch { statusRefused++; }
          }
          const oversized = api.createPublicRunnerSignaling(async () =>
            new Response(new ReadableStream({
              start(controller) {controller.enqueue(new Uint8Array(131_073));},
              cancel() {return new Promise<void>(() => {});},
            }), {status: 200}),
          {id: 'A'.repeat(43), registrationId: 'reg', runnerId: 'run'});
          const oversizedResult = await Promise.race([
            oversized.receive(-1, abort).then(() => 'accepted', () => 'rejected'),
            new Promise<string>(resolve => setTimeout(() => resolve('stalled'), 1000)),
          ]);
          return {events, wrongRouteRefused, expiredRefused, statusRefused, oversizedResult};
        });
        assert.deepEqual(result.events, [{sequence: 0, message: {version: 1, kind: 'end'}}]);
        assert.equal(result.wrongRouteRefused, true);
        assert.equal(result.expiredRefused, true);
        assert.equal(result.statusRefused, 8);
        assert.equal(result.oversizedResult, 'rejected');
        assert.deepEqual(calls.map(call => call.path),
          ['/coordination/v1/submit', '/coordination/v1/receive']);
        for (const call of calls) {
          assert.equal(call.method, 'POST');
          assert.equal(call.auth, 'Bearer test-token');
          assert.equal(call.cookie, undefined);
          assert.equal(call.origin, 'https://app.example');
          const body = JSON.parse(call.body);
          assert.equal(body.id, 'A'.repeat(43));
          assert.equal(Object.hasOwn(body, 'browser_sha256'), false);
        }
        assert.deepEqual(JSON.parse(calls[0]!.body),
          {id: 'A'.repeat(43), sequence: 0, message: {version: 1, kind: 'end'}});
        assert.deepEqual(JSON.parse(calls[1]!.body), {id: 'A'.repeat(43), after: -1});
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
