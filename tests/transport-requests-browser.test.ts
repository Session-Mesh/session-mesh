// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The UI started with another transport adapter (MeshUI.start, static/transport-contract.ts), here the
// in-memory adapter of tests/helpers/test-transport.ts, on a desktop and a phone layout:
//   - the listing, an upload of binary bytes and a document description go through the adapter, the
//     listing's body streamed in small chunks; a request the adapter fails shows the existing message;
//   - terminals and documents, which this adapter does not carry, are reported in the pane and never
//     opened from the page's origin;
//   - a 401 calls the unauthenticated hook and never leaves for /login;
//   - an open() that rejects shows the unavailable banner and sends nothing; onUnavailable does the
//     same after start and stops polling; dispose() aborts the request in flight and is called last.
// The fixture serves only the page and its static files: any other request reaching it, a WebSocket
// upgrade included, is a request that bypassed the adapter, and fails the test.
// Needs MESH_CHROMIUM (skipped without it; MESH_REQUIRE_BROWSER=1 makes the absence a failure).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {build} from 'esbuild';
import {chromium, type Browser, type Page} from 'playwright-core';
import {BROWSER_LOCALE, chromiumLaunchOptions} from './helpers/browser-launch.ts';
import type {RecordedRequest, createTestTransport} from './helpers/test-transport.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const STATIC = path.join(ROOT, 'static');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const en = JSON.parse(fs.readFileSync(path.join(STATIC, 'i18n/en.json'), 'utf8')) as Record<string, string>;

const LAYOUTS = [
  {name: 'desktop', options: {viewport: {width: 1000, height: 700}}},
  {name: 'phone', options: {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true}},
] as const;

// The page's own entry, in place of static/local-entry.js: the options come from the test's init script.
const ENTRY = `
const options = globalThis.transportTestOptions();
globalThis.testRoutes = options.routes;
// An upload destination that accepts nothing: the paths are never inserted anywhere.
globalThis.NO_DESTINATION = () => ({kind: 'compose', owner: {revision: 0, target: {displayName: 'alpha'}, acceptsUpload: () => false}});
globalThis.testTransport = MeshTestTransport.createTestTransport(options);
globalThis.unauthenticatedCalls = 0;
globalThis.started = MeshUI.start({transport: testTransport.transport, storagePrefix: 'adapter',
  unauthenticated: () => { globalThis.unauthenticatedCalls++; }});
globalThis.startOutcome = started.then(() => 'started', error => error?.name ?? String(error));
`;

// Bytes no UTF-8 decoder would round-trip.
const BINARY = [0, 255, 254, 128, 192, 193, 10, 13, 0, 200, 1, 2, 3, 0xc3, 0x28, 0xff];

// Routes, as page code: a listing with one session whose label needs multibyte characters split across
// the chunk boundaries, uploads, and a document description.
const ROUTES = `
const json = (value, status = 200) => new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json'}});
const listing = () => ({mesh: [{id: 'alpha', name: 'alpha', kind: 'mesh', created: 1234, pty_capabilities: ['acknowledged_input_v1'],
  cwd: '/tmp/alpha', pid: 7, label: 'Été ✓ alpha'}], external: [], home: '/tmp', now: Date.now() / 1000,
  management: {state: 'observed', sessions: []}});
const chunks = (value) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const parts = [];
  for (let at = 0; at < bytes.length; at += 5) parts.push(bytes.slice(at, at + 5));
  return MeshTestTransport.chunked(parts, {headers: {'Content-Type': 'application/json'}});
};
const routes = {
  '/api/sessions': () => chunks(listing()),
  '/api/dirs': () => json([]),
  '/api/history': () => json({sessions: [], full: true, gen: 't'}),
  '/api/upload': request => json({path: '/tmp/up/' + new URL(request.input, location.href).searchParams.get('name')}),
  '/api/view': () => json({url: '/view/v2.f.capability/tmp/notes.md', target: '/tmp/notes.md', kind: 'markdown', ext: 'md',
    sandbox: 'allow-scripts', inert: false}),
};
`;

declare const testTransport: ReturnType<typeof createTestTransport>;
declare const testRoutes: Record<string, (request: RecordedRequest) => unknown>;
declare const startOutcome: Promise<string>;
declare const started: Promise<{dispose(): void; refresh(): Promise<void>}>;
declare const unauthenticatedCalls: number;
declare const active: {conn?: {initializing: boolean}} | null;
declare function beginUpload(files: File[], destination: unknown): unknown;
declare function NO_DESTINATION(): unknown;
declare function find(id: string): {label?: string} | undefined;
declare function openSession(id: string): void;
declare function openWeb(target: string): Promise<void>;
declare function localMeshEffectsAllowed(): boolean;
declare function requestLocal(input: string, init?: RequestInit): Promise<Response>;

describe('transport adapter requests', {skip}, () => {
  let server: http.Server;
  let origin = '';
  let browser: Browser;
  let transportScript = '';
  const reached: string[] = [];   // every request the fixture saw
  const upgrades: string[] = [];  // WebSocket upgrades, which a request handler never sees

  const served = (pathname: string): string | null => {
    if (pathname === '/') return path.join(STATIC, 'index.html');
    if (!pathname.startsWith('/static/')) return null;
    const file = path.resolve(STATIC, decodeURIComponent(pathname.slice('/static/'.length)));
    return file.startsWith(STATIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
  };

  before(async () => {
    const bundle = await build({entryPoints: [path.join(ROOT, 'tests/helpers/test-transport.ts')], bundle: true,
      format: 'iife', target: 'es2022', write: false});
    transportScript = bundle.outputFiles[0]!.text;
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://fixture').pathname;
      reached.push(pathname);
      if (pathname === '/test/transport.js' || pathname === '/test/entry.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(pathname === '/test/entry.js' ? ENTRY : transportScript);
        return;
      }
      const file = served(pathname);
      if (!file) { response.writeHead(404); response.end(); return; }
      let body: string | Buffer = fs.readFileSync(file);
      if (pathname === '/') {
        body = body.toString('utf8').replace(/<!-- mesh:local-entry:start -->[^]*<!-- mesh:local-entry:end -->/,
          '<script src="/test/transport.js"></script><script src="/test/entry.js"></script>');
      }
      response.setHeader('Content-Type', file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.css') ? 'text/css'
        : file.endsWith('.json') ? 'application/json' : file.endsWith('.svg') ? 'image/svg+xml'
          : /\.(?:m?js)$/.test(file) ? 'text/javascript' : 'application/octet-stream');
      response.end(body);
    });
    server.on('upgrade', (request, socket) => { upgrades.push(request.url ?? ''); socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--mute-audio', '--disable-gpu']));
  });
  after(async () => {
    await browser?.close();
    server?.close();
  });

  // Only the page, its static files (the icon the browser asks for included) and the test scripts may
  // reach the fixture.
  const PAGE_STATIC = new Set(['/', '/favicon.svg', '/favicon.ico']);
  const assertNoBypass = (from: number) => {
    const bypassed = reached.slice(from).filter(pathname =>
      !PAGE_STATIC.has(pathname) && !pathname.startsWith('/static/') && !pathname.startsWith('/test/'));
    assert.deepEqual(bypassed, [], 'no request bypasses the adapter');
    assert.deepEqual(upgrades, [], 'no WebSocket reaches the page origin');
  };

  async function open(layout: typeof LAYOUTS[number], setup: string): Promise<{page: Page; errors: string[]; sockets: string[]}> {
    const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
    const page = await context.newPage();
    const errors: string[] = [];
    const sockets: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('websocket', socket => sockets.push(socket.url()));
    await page.addInitScript(`globalThis.transportTestOptions = () => { ${ROUTES}\n${setup} };`);
    await page.goto(origin);
    return {page, errors, sockets};
  }
  const requests = (page: Page) => page.evaluate(() => testTransport.requests.map(request => ({...request})));

  for (const layout of LAYOUTS) {
    test(`${layout.name}: workflows use the adapter; terminals and documents are reported, not opened`, {timeout: 60_000}, async () => {
      const from = reached.length;
      const {page, errors, sockets} = await open(layout, `return {routes, documents: 'unsupported'};`);
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      // The listing arrived through the adapter, its body read in 5-byte chunks.
      assert.equal(await page.evaluate(() => find('alpha')?.label), 'Été ✓ alpha');
      const listed = (await requests(page)).filter(request => request.path.startsWith('/api/sessions'));
      assert.ok(listed.length >= 1 && listed.every(request => request.outcome === 'response' && request.status === 200));

      // A terminal: the pane says the adapter does not carry it; no socket is opened anywhere.
      await page.evaluate(() => openSession('alpha'));
      // Once the pane tried to connect, no socket opened, in the page or at the fixture.
      await page.waitForFunction(() => active?.conn && !active.conn.initializing);
      await page.waitForTimeout(500);
      assert.deepEqual(sockets, [], 'no WebSocket in the page');
      assert.deepEqual(upgrades, [], 'no WebSocket reaches the page origin');
      const connection = page.locator('.conn.bad', {hasText: en['transport.terminalUnsupported']!});
      await connection.first().waitFor({state: 'visible'});
      assert.deepEqual(await page.evaluate(() => testTransport.events.filter(event => event === 'openTerminal')), []);

      // A binary upload: the adapter receives the File's bytes unchanged. Without a terminal no pane offers an
      // upload destination yet, so the UI's upload (beginUpload) is started for a destination that inserts nothing.
      await page.evaluate(bytes => beginUpload([new File([new Uint8Array(bytes)], 'payload.bin')], NO_DESTINATION()), BINARY);
      await page.waitForFunction(() => testTransport.requests.some(request => request.path.startsWith('/api/upload') && request.outcome === 'response'));
      const upload = (await requests(page)).find(request => request.path.startsWith('/api/upload'))!;
      assert.equal(upload.method, 'POST');
      assert.equal(upload.path, '/api/upload?name=payload.bin');
      assert.equal(upload.bodyKind, 'blob');
      assert.deepEqual(upload.body, BINARY);

      // A request the adapter fails (a network failure, typed TransportNetworkError): the existing upload
      // message, in the upload's status, carries the adapter's message.
      await page.evaluate(() => { testRoutes['/api/upload'] = () => ({network: true}); });
      await page.evaluate(() => beginUpload([new File(['x'], 'second.txt')], NO_DESTINATION()));
      await page.waitForFunction(() => testTransport.requests.some(request => request.path === '/api/upload?name=second.txt' && request.outcome === 'network'));
      const failure = en['upload.failed']!.replace('{message}', 'transport network failure');
      await page.waitForFunction(text => document.body.textContent?.includes(text), failure);

      // A document: described through the adapter, then reported in its pane; no frame is loaded.
      await page.evaluate(() => openWeb('/tmp/notes.md'));
      await page.locator('.transport-unsupported').first().waitFor();
      assert.equal(await page.locator('.transport-unsupported').first().textContent(), en['transport.documentsUnsupported']);
      const view = (await requests(page)).find(request => request.path === '/api/view')!;
      assert.equal(view.method, 'POST');
      assert.equal(JSON.parse(Buffer.from(view.body!).toString('utf8')).target, '/tmp/notes.md');
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('iframe')].map(frame => frame.getAttribute('src')).filter(Boolean)), []);

      assert.deepEqual(sockets, []);
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: an adapter that cannot open leaves the page unavailable and sends nothing`, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, openFails: true};`);
      assert.equal(await page.evaluate(() => startOutcome), 'TransportUnavailableError');
      const banner = page.locator('#transport-unavailable');
      await banner.waitFor();
      assert.equal(await banner.textContent(), en['transport.unavailable']);
      assert.equal(await banner.getAttribute('role'), 'alert');
      assert.deepEqual(await requests(page), []);
      assert.deepEqual(await page.evaluate(() => testTransport.events), ['open', 'dispose']);
      assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
      // A later action is refused by the page itself, before the adapter.
      await assert.rejects(page.evaluate(() => requestLocal('/api/dirs')));
      assert.deepEqual(await requests(page), []);
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });
  }

  test('a 401 calls the unauthenticated hook and does not leave for /login', async () => {
    const from = reached.length;
    const {page} = await open(LAYOUTS[0], `routes['/api/sessions'] = () => new Response('{}', {status: 401});\nreturn {routes};`);
    await page.waitForFunction(() => unauthenticatedCalls === 1);
    assert.equal(page.url(), origin);
    assert.ok(!reached.slice(from).includes('/login'));
    assertNoBypass(from);
    await page.context().close();
  });

  test('onUnavailable after start shows the banner, disposes the adapter and stops polling', {timeout: 30_000}, async () => {
    const from = reached.length;
    const {page, errors} = await open(LAYOUTS[0], `return {routes};`);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    await page.evaluate(() => testTransport.becomeUnavailable('gone'));
    await page.locator('#transport-unavailable').waitFor();
    assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
    const events = await page.evaluate(() => testTransport.events);
    assert.deepEqual(events.slice(-2), ['unavailable', 'dispose']);
    const count = (await requests(page)).length;
    await page.waitForTimeout(4_500);   // past the 4000 ms listing cadence
    assert.equal((await requests(page)).length, count, 'no request after the transport became unavailable');
    assert.ok(!(await page.evaluate(() => testTransport.events)).some(event => event.startsWith('refused')),
      'the page does not even try the adapter again');
    assertNoBypass(from);
    assert.deepEqual(errors, []);
    await page.context().close();
  });

  test('dispose aborts the request in flight, then disposes the adapter last', {timeout: 30_000}, async () => {
    const from = reached.length;
    // The second listing (the 4000 ms poll) is held until it is aborted.
    const {page, errors} = await open(LAYOUTS[0], `let listings = 0;
const first = routes['/api/sessions'];
routes['/api/sessions'] = request => ++listings === 1 ? first(request) : new Promise(() => {});
return {routes};`);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    await page.waitForFunction(() => testTransport.requests.some(request => request.path.startsWith('/api/sessions') && request.outcome === 'pending'),
      undefined, {timeout: 10_000});
    await page.evaluate(() => started.then(control => control.dispose()));
    const held = (await requests(page)).filter(request => request.path.startsWith('/api/sessions'));
    assert.equal(held.at(-1)!.outcome, 'aborted', 'the held listing was aborted through its AbortSignal');
    assert.equal((await page.evaluate(() => testTransport.events)).at(-1), 'dispose');
    // The adapter refuses anything after dispose with its typed error.
    assert.equal(await page.evaluate(() => testTransport.transport.request('/api/dirs').then(() => 'resolved', error => error.name)),
      'TransportUnavailableError');
    assertNoBypass(from);
    assert.deepEqual(errors, []);
    await page.context().close();
  });
});
