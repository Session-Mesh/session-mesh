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

test('Chrome desktop and phone gate runner frames until signed pairing ready', {skip}, async () => {
  const bundle = await build({stdin: {contents: `export * from './static/browser-pairing-v1.ts';
    export {decodeBase64url32} from './static/local-pairing-v1.ts';`,
  resolveDir: process.cwd(), sourcefile: 'browser-pairing-v1-test.ts', loader: 'ts'},
  bundle: true, write: false, format: 'iife', globalName: 'BrowserPairingTest', target: 'es2022'});
  const browser = await chromium.launch(chromiumLaunchOptions(chrome, ['--no-sandbox']));
  try {
    for (const width of [1360, 390]) {
      const page = await browser.newPage({viewport: {width, height: 844}, isMobile: width === 390,
        hasTouch: width === 390});
      try {
        await page.route('http://localhost:3000/', route => route.fulfill({status: 200,
          contentType: 'text/html', body: '<!doctype html><title>Pairing gate</title>'}));
        await page.goto('http://localhost:3000/');
        await page.evaluate((now: number) => { Date.now = () => now * 1000; }, vectors.context.now);
        await page.addScriptTag({content: bundle.outputFiles[0]!.text});
        const result = await page.evaluate(async (data: any) => {
          const api = (window as typeof window & {BrowserPairingTest: any}).BrowserPairingTest;
          const bytes = (value: string): Uint8Array => api.decodeBase64url32(value);
          const envelope = (kind: string, value: any): string => JSON.stringify({kind,
            input: value.input, signature: value.signature});
          const channel = {readyState: 'open', onmessage: null as null | ((event: {data: unknown}) => void),
            onclose: null as null | (() => void), onerror: null as null | (() => void), sent: [] as string[],
            ordered: true, maxRetransmits: null, maxPacketLifeTime: null, label: 'terminal-output',
            binaryType: 'arraybuffer', events: new EventTarget(),
            send(value: string) {
              this.sent.push(value);
              if (JSON.parse(value).kind === 'pairing_ready_v1')
                this.receive('{"v":2,"t":"inventory","sessions":[{"name":"shell","created":42}]}');
              else queueMicrotask(() => this.receive('{"v":2,"t":"history_end"}'));
            },
            addEventListener(type: string, listener: EventListener) { this.events.addEventListener(type, listener); },
            removeEventListener(type: string, listener: EventListener) { this.events.removeEventListener(type, listener); },
            close() { this.readyState = 'closed'; this.onclose?.(); this.events.dispatchEvent(new Event('close')); },
            receive(value: unknown) { this.onmessage?.({data: value}); }};
          const expected = {runnerPublicKey: Uint8Array.from(data.runner_key_bytes), account: data.context.account,
            registration: data.context.registration, runner: data.context.runner,
            browserFingerprint: bytes(data.context.browser_fingerprint),
            runnerFingerprint: bytes(data.context.runner_fingerprint),
            pairingChallenge: bytes(data.context.pairing_challenge), attemptNonce: bytes(data.context.attempt_nonce),
            offerSdp: data.context.offer, answerSdp: data.context.answer, nowSeconds: data.context.now,
            certificateExpiresMs: (data.context.expires + 1) * 1000};
          const pending = api.awaitBrowserPairingProof({channel, expected});
          channel.receive(envelope('pairing_approval_v1', data.approval));
          const before = channel.sent.length;
          channel.receive(envelope('pairing_attestation_v1', data.attestation));
          const ready = await pending;
          const source = ready.attachOutput({protocol: 'inventory-v2',
            chooseSession: async (sessions: any[]) => sessions[0], signal: new AbortController().signal},
          async () => new Response(null, {status: 200}));
          const session = await source.ready;
          const frames: Array<string | ArrayBuffer> = [];
          source.openTerminal({name: session.name, created: session.created, rows: 24, cols: 80,
            inputAck: null, mode: 'output-only'},
          {opened() {}, frame(value: string | ArrayBuffer) { frames.push(value); }, closed() {}});
          await Promise.resolve();
          channel.receive(Uint8Array.of(1, 2, 3).buffer);
          return {before, sent: channel.sent.map((text: string) => JSON.parse(text)),
            session, terminal: frames.filter(value => value instanceof ArrayBuffer)
              .map(value => Array.from(new Uint8Array(value as ArrayBuffer))),
            approval: ready.approval.account};
        }, vectors);
        assert.deepEqual(result, {before: 0, sent: [{kind: 'pairing_ready_v1',
          attempt_nonce: vectors.context.attempt_nonce}, {v: 2, t: 'select', name: 'shell', created: 42}],
        session: {name: 'shell', created: 42}, terminal: [[1, 2, 3]], approval: vectors.context.account});
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
});
