// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {chromium} from 'playwright-core';
import ts from 'typescript';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const key = Buffer.from(Uint8Array.from({length: 32}, (_, i) => i)).toString('base64url');
const challenge = Buffer.from(Uint8Array.from({length: 32}, (_, i) => i + 32)).toString('base64url');
const qr = JSON.stringify({version: 1, runner_public_key: key, pairing_challenge: challenge});

test('Chrome desktop and phone parse local pairing text and generate a fresh nonce', {skip}, async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const phone of [false, true]) {
      const page = await browser.newPage({viewport: {width: phone ? 390 : 1360, height: 844},
        isMobile: phone, hasTouch: phone});
      try {
        await page.route('https://pairing.test/**', route => {
          const pathname = new URL(route.request().url()).pathname;
          if (pathname === '/') return route.fulfill({contentType: 'text/html', body: '<!doctype html>'});
          if (pathname !== '/browser-local-pairing.ts' && pathname !== '/demo-view-contract.ts')
            return route.abort();
          const source = readFileSync(new URL(`../static${pathname}`, import.meta.url), 'utf8');
          const body = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022}}).outputText;
          return route.fulfill({contentType: 'text/javascript', body});
        });
        await page.goto('https://pairing.test/');
        const result = await page.evaluate(async text => {
          const {parseLocalRunnerPairing, newInitialPairingAnswer} =
            await import('/browser-local-pairing.ts');
          const parsed = parseLocalRunnerPairing(text);
          const first = newInitialPairingAnswer(parsed);
          const second = newInitialPairingAnswer(parsed);
          let rejectsUrl = false;
          try { parseLocalRunnerPairing(`https://pairing.test/?value=${encodeURIComponent(text)}`); }
          catch { rejectsUrl = true; }
          return {parsed, first, second, rejectsUrl, touch: navigator.maxTouchPoints > 0};
        }, qr);
        assert.deepEqual(result.parsed, {runnerPublicKey: key, pairingChallenge: challenge});
        assert.equal(result.first.pairing_challenge, challenge);
        assert.equal(Buffer.from(result.first.attempt_nonce, 'base64url').length, 32);
        assert.notEqual(result.first.attempt_nonce, result.second.attempt_nonce);
        assert.equal(result.rejectsUrl, true);
        assert.equal(result.touch, phone);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
