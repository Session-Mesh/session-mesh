// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const chrome = process.env.MESH_CHROMIUM ?? '';
const skip = !chrome && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const vectors = JSON.parse(fs.readFileSync(new URL('./vectors/local-device-pairing-v1.json', import.meta.url),
  'utf8'));

test('Chrome desktop and phone verify signed pairing evidence with WebCrypto', {skip}, async () => {
  const bundle = await build({stdin: {contents: `export * from './static/local-pairing-v1.ts';`,
    resolveDir: process.cwd(), sourcefile: 'local-pairing-browser-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'PairingTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.route('http://localhost:3000/', route => route.fulfill({status: 200,
          contentType: 'text/html', body: '<!doctype html><title>Pairing test</title>'}));
        await page.goto('http://localhost:3000/');
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const result = await page.evaluate(async (data: any) => {
          const api = (window as typeof window & {PairingTest: any}).PairingTest;
          const bytes = (value: string): Uint8Array => api.decodeBase64url32(value);
          const frame = (kind: string, value: any): string => JSON.stringify({kind,
            input: value.input, signature: value.signature});
          const approval = frame('pairing_approval_v1', data.approval);
          const attestation = frame('pairing_attestation_v1', data.attestation);
          const expected = {runnerPublicKey: Uint8Array.from(data.runner_key_bytes), account: data.context.account,
            registration: data.context.registration, runner: data.context.runner,
            browserFingerprint: bytes(data.context.browser_fingerprint),
            runnerFingerprint: bytes(data.context.runner_fingerprint),
            pairingChallenge: bytes(data.context.pairing_challenge), attemptNonce: bytes(data.context.attempt_nonce),
            offerSdp: data.context.offer, answerSdp: data.context.answer, nowSeconds: data.context.now,
            certificateExpiresMs: (data.context.expires + 1) * 1000};
          await api.verifyPairingEvidence(approval, attestation, expected);
          const mutable = {...expected, browserFingerprint: Uint8Array.from(expected.browserFingerprint)};
          let changed = false;
          const changingSubtle = {
            importKey: async (...args: any[]) => {
              if (!changed) {
                changed = true;
                mutable.account = 'substituted';
                mutable.browserFingerprint.fill(0);
                mutable.answerSdp = 'substituted';
              }
              return (crypto.subtle.importKey as any)(...args);
            },
            verify: (...args: any[]) => (crypto.subtle.verify as any)(...args),
            digest: (...args: any[]) => (crypto.subtle.digest as any)(...args),
          };
          await api.verifyPairingEvidence(approval, attestation, mutable, changingSubtle);
          let rejects = 0;
          for (const rejected of data.reject) {
            try {
              await api.verifyPairingEvidence(frame('pairing_approval_v1', rejected.approval ?? data.approval),
                frame('pairing_attestation_v1', rejected.attestation ?? data.attestation),
                {...expected, nowSeconds: rejected.now ?? expected.nowSeconds});
            } catch { rejects++; }
          }
          return {rejects, subtle: !!crypto.subtle, changed};
        }, vectors);
        assert.deepEqual(result, {rejects: vectors.reject.length, subtle: true, changed: true});
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
