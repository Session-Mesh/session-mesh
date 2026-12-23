// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Standalone benchmark for the sandboxed document renderer. Run in each built checkout:
//   export MESH_WEB_CMD="$PWD/ocaml/_build/default/web/mesh_web_main.exe"
//   export MESH_PTYHOST_CMD="$PWD/ocaml/_build/default/bin/mesh_ptyhost_main.exe"
//   export MESH_MESH_HISTORY_CMD="$PWD/ocaml/_build/default/bin/mesh_history_main.exe"
//   MESH_CHROMIUM=... node --experimental-strip-types tests/perf-markdown-assets.ts
// PERF_SAMPLES (default 30), PERF_CASES (plain, code, mermaid, comma separated) and
// PERF_NETWORKS (native, throttled) select the corpus. PERF_DOWN_BPS and PERF_LATENCY_MS
// configure the proxy's shared downstream link (default 1 MB/s and 100 ms response latency).
// A fresh Chromium context for each cold/repeated pair isolates the browser HTTP cache. The reverse
// proxy forwards bytes unchanged and counts actual encoded HTTP response body bytes of the Markdown
// document and its libraries, excluding headers and capability metadata.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import type {Request} from 'playwright-core';
import {Batch0Mesh, writeDoc} from './browser-fixtures/batch0-harness.ts';
import {showLayout} from './browser-fixtures/batch0-session-documents.ts';

const samples = Number(process.env.PERF_SAMPLES ?? 30);
assert.ok(Number.isInteger(samples) && samples > 0);
const timeout = Number(process.env.PERF_TIMEOUT_MS ?? 30000);
const corpus = {
  plain: '# Synthetic report\n\nA paragraph with **emphasis** and [a link](#details).\n\n## Details\n\n- One\n- Two\n',
  code: '# Synthetic report\n\nThe code follows.\n\n```javascript\nconst answer = 42;\nconsole.log(answer);\n```\n',
  mermaid: '# Synthetic report\n\nThe diagram follows.\n\n```mermaid\ngraph TD\n  A --> B\n  B --> C\n```\n',
};
type Kind = keyof typeof corpus;
type Transfer = {asset: string; status: number; bytes: number; encoding: string | null; cacheControl: string | null; conditional: boolean};
type Trial = {kind: Kind; network: string; load: string; i: number; basic?: number; enhanced?: number; assets: Transfer[];
  requestedAssets: string[]; bodyBytes: number; libraryBytes: number; error?: string};
const output = (value: object) => console.log(JSON.stringify(value));
const mesh = new Batch0Mesh();
const now = () => performance.now();
const round = (n: number) => Math.round(n * 10) / 10;
let active: Trial | undefined;
let backend: URL;
let wireAvailableAt = 0;
const latencyMs = Number(process.env.PERF_LATENCY_MS ?? 100);
const bytesPerSecond = Number(process.env.PERF_DOWN_BPS ?? 1000000);
assert.ok(Number.isFinite(latencyMs) && latencyMs >= 0 && Number.isFinite(bytesPerSecond) && bytesPerSecond > 0);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const proxy = http.createServer((request, response) => {
  const pathname = new URL(request.url!, backend).pathname;
  const asset = pathname.startsWith('/viewlib/') ? path.basename(pathname) : pathname.startsWith('/view/') ? 'document' : null;
  const trial = active;
  const upstream = http.request({hostname: backend.hostname, port: backend.port, method: request.method,
    path: request.url, headers: request.headers}, received => {
    let bytes = 0;
    if (asset && trial) {
      response.on('finish', () => trial.assets.push({asset, status: received.statusCode!, bytes,
        encoding: String(received.headers['content-encoding'] ?? '') || null,
        cacheControl: String(received.headers['cache-control'] ?? '') || null,
        conditional: Boolean(request.headers['if-none-match'] || request.headers['if-modified-since'])}));
    }
    if (trial?.network === 'throttled' && (asset || pathname === '/api/view')) {
      // Sandboxed documents may be out-of-process Chromium frames, where a CDP emulation
      // command on the parent target does not throttle their resources. Apply one shared
      // downstream link budget here, including the capability exchange and all document assets.
      void (async () => {
        await sleep(latencyMs);
        response.writeHead(received.statusCode!, received.headers);
        for await (const chunk of received) {
          wireAvailableAt = Math.max(wireAvailableAt, now()) + chunk.length * 1000 / bytesPerSecond;
          await sleep(Math.max(0, wireAvailableAt - now()));
          if (response.destroyed) return;
          bytes += chunk.length;
          if (!response.write(chunk)) await once(response, 'drain');
        }
        response.end();
      })().catch(() => response.destroy());
    } else {
      received.on('data', chunk => bytes += chunk.length);
      response.writeHead(received.statusCode!, received.headers);
      received.pipe(response);
    }
  });
  request.pipe(upstream);
  upstream.on('error', () => response.destroy());
});
// Transparent WebSocket forwarding keeps the app and future control transport operating normally.
proxy.on('upgrade', (request, socket, head) => {
  const upstream = http.request({hostname: backend.hostname, port: backend.port, method: request.method,
    path: request.url, headers: request.headers});
  upstream.on('upgrade', (response, target, first) => {
    socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${response.rawHeaders.map((v, i) => i % 2 ? `${v}\r\n` : `${v}: `).join('')}\r\n`);
    if (head.length) target.write(head);
    if (first.length) socket.write(first);
    socket.pipe(target); target.pipe(socket);
    socket.on('error', () => target.destroy());
    target.on('error', () => socket.destroy());
    socket.on('close', () => target.destroy());
    target.on('close', () => socket.destroy());
  });
  upstream.on('response', () => socket.destroy());
  upstream.on('error', () => socket.destroy());
  upstream.end();
});
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {n: sorted.length, p50: sorted.length ? round(sorted[Math.ceil(sorted.length * .50) - 1]!) : null,
    p95: sorted.length ? round(sorted[Math.ceil(sorted.length * .95) - 1]!) : null,
    max: sorted.length ? round(sorted.at(-1)!) : null};
}

declare function openWeb(target: string): Promise<void>;

try {
  await mesh.start();
  backend = new URL(mesh.base);
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  mesh.base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const home = mesh.homeDir();
  const trials: Trial[] = [];
  let configurationReported = false;
  for (const kind of Object.keys(corpus) as Kind[]) {
    if (process.env.PERF_CASES && !process.env.PERF_CASES.split(',').includes(kind)) continue;
    for (const network of ['native', 'throttled']) {
      if (process.env.PERF_NETWORKS && !process.env.PERF_NETWORKS.split(',').includes(network)) continue;
      for (let i = 0; i < samples; i++) {
        const page = await mesh.page({viewport: {width: 1500, height: 1000}, colorScheme: 'light'});
        try {
          await showLayout(page, mesh, ['']);
          if (!configurationReported) {
            const cdp = await page.context().newCDPSession(page);
            const version = await cdp.send('Browser.getVersion');
            await cdp.detach();
            output({type: 'configuration', browser: version.product, node: process.version,
              samples, viewport: {width: 1500, height: 1000}, bytesPerSecond, latencyMs, timeoutMs: timeout});
            configurationReported = true;
          }
          const pending = new Set<Request>();
          page.on('request', request => {
            const pathname = new URL(request.url()).pathname;
            if (!active) return;
            if (pathname.startsWith('/viewlib/')) active.requestedAssets.push(path.basename(pathname));
            if (pathname.startsWith('/viewlib/') || pathname.startsWith('/view/')) pending.add(request);
          });
          page.on('requestfinished', request => pending.delete(request));
          page.on('requestfailed', request => pending.delete(request));
          const cold = writeDoc(home, `${kind}-${i}-cold.md`, corpus[kind]);
          const other = writeDoc(home, `${kind}-${i}-other.md`, corpus[kind]);
          for (const [load, target] of [['cold', cold], ['repeat-other', other], ['repeat-original', cold]]) {
            const trial: Trial = {kind, network, load, i, assets: [], requestedAssets: [], bodyBytes: 0, libraryBytes: 0};
            trials.push(trial);
            active = trial;
            wireAvailableAt = now();
            const started = now();
            try {
              const navigation = page.waitForEvent('framenavigated', {predicate: frame => new URL(frame.url()).pathname.endsWith(`/${path.basename(target)}`), timeout});
              await page.evaluate(target => { void openWeb(target); }, target);
              const frame = await navigation;
              // H1 is the same initial content for every document. Require actual visibility inside the pane.
              const basic = frame.waitForFunction(() => {
                const heading = document.querySelector('#doc h1');
                return heading && heading.getClientRects().length > 0 && getComputedStyle(heading).visibility === 'visible';
              }, undefined, {timeout}).then(() => { trial.basic = now() - started; });
              const enhancedSelector = kind === 'code' ? '#doc code.hljs span' : kind === 'mermaid' ? '#doc pre.mermaid svg' : '#doc h1';
              const enhanced = frame.waitForFunction(({selector, kind}) => {
                const node = document.querySelector(selector);
                if (!node || !node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') return false;
                if (kind !== 'code') return true;
                return [...document.querySelectorAll<HTMLLinkElement>('link[href*="hljs-"]')]
                  .some(link => link.sheet && matchMedia(link.media).matches);
              }, {selector: enhancedSelector, kind}, {timeout}).then(() => { trial.enhanced = now() - started; });
              await Promise.all([basic, enhanced]);
              await frame.waitForLoadState('load', {timeout});
              const deadline = now() + timeout;
              while (pending.size && now() < deadline) await sleep(20);
              assert.equal(pending.size, 0, 'document assets did not finish');
            } catch (error) {
              trial.error = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'trial-failed';
            } finally {
              trial.bodyBytes = trial.assets.reduce((total, asset) => total + asset.bytes, 0);
              trial.libraryBytes = trial.assets.filter(asset => asset.asset !== 'document').reduce((total, asset) => total + asset.bytes, 0);
              active = undefined;
              output({type: 'trial', ...trial, basic: trial.basic === undefined ? null : round(trial.basic),
                enhanced: trial.enhanced === undefined ? null : round(trial.enhanced)});
            }
          }
        } finally { await page.context().close(); }
      }
      for (const load of ['cold', 'repeat-other', 'repeat-original']) {
        const group = trials.filter(t => t.kind === kind && t.network === network && t.load === load);
        output({type: 'summary', kind, network, load, attempted: group.length, errors: group.filter(t => t.error).length,
          timeouts: group.filter(t => t.error === 'timeout').length,
          ...(network === 'throttled' ? {bytesPerSecond, latencyMs} : {}),
          basic: distribution(group.flatMap(t => t.basic === undefined ? [] : [t.basic])),
          enhanced: distribution(group.flatMap(t => t.enhanced === undefined ? [] : [t.enhanced])),
          bodyBytes: distribution(group.map(t => t.bodyBytes)), libraryBytes: distribution(group.map(t => t.libraryBytes)),
          assetRequests: [...new Set(group.flatMap(t => t.requestedAssets))].sort()});
      }
    }
  }
} finally {
  await mesh.stop();
  proxy.closeAllConnections();
  if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
}
