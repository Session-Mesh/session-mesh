// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The UI started with another transport adapter (MeshUI.start, static/transport-contract.ts), here the
// in-memory adapter of tests/helpers/test-transport.ts, on a desktop and a phone layout:
//   - the listing, an upload of binary bytes and a document description go through the adapter, the
//     listing's body streamed in small chunks; a request the adapter fails shows the existing message;
//   - a terminal opens through the adapter's openTerminal, never as a socket to the page's origin (its
//     channel stays connecting here: tests/transport-terminal-browser.test.ts drives one); documents, which
//     this adapter does not carry, are reported in the pane and never opened from the page's origin;
//   - a 401 calls the unauthenticated hook and never leaves for /login;
//   - "What's new" of the update notice, the Projects view's document panel and "open in a new tab" load
//     nothing from the page's origin when the adapter declares documents unsupported, and the Markdown
//     libraries (/viewlib) are never loaded;
//   - an open() that rejects shows the unavailable banner and sends nothing; an open() that is slow lets
//     nothing happen before it resolves; onUnavailable during the subscription, during the first listing
//     or after start leaves the page unavailable (start() rejects in the first two cases), and polling
//     stops; an onUnavailable that throws fails closed the same way (start() rejects with
//     TransportUnavailableError, its cause attached, and dispose() is called once); dispose() aborts the
//     request in flight and is called last;
//   - nothing the listing, the sessions or the documents give is kept in this browser (localStorage,
//     sessionStorage, IndexedDB, caches) or in the URL and its history; pins use the start's storagePrefix
//     and keep only {agent, id}, their labels shown from the listing and the History in the page's memory,
//     a guessed mark from the live session's guessed id;
//   - a Projects text link to the page's own origin stays text when documents are unsupported;
//   - the adapter's capabilities are read once, a getter adapter included: changing them after start opens nothing from the page's
//     origin; dispose() is still called when an earlier step of the disposal throws, or when onUnavailable
//     returned something other than a function.
// What may load from the page's origin under any adapter is the application's own code
// (static/transport-contract.ts): the page, what static/index.html names, the interface catalogues and the
// modules in SHIPPED_MODULES, with no query but the client version (and an import attempt number). Any
// other request reaching the fixture, a WebSocket upgrade included, bypassed the adapter and fails the test.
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
import {parse, historySupported, idleObservable, manualResume, newline, recovery} from '../static/client-presentation.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const STATIC = path.join(ROOT, 'static');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const en = JSON.parse(fs.readFileSync(path.join(STATIC, 'i18n/en.json'), 'utf8')) as Record<string, string>;
const INDEX = fs.readFileSync(path.join(STATIC, 'index.html'), 'utf8');

// The application code the page imports from its origin after start (static/app.js): immutable files the
// app ships, which carry no session content. A module added here is one the owner's rule allows
// (static/transport-contract.ts); anything else under /static/ (/static/board.html, for one) still fails.
const SHIPPED_MODULES = new Set(['/static/projects.js', '/static/work-view.js', '/static/flow-view.js']);
// What static/index.html loads itself, path and query exactly as the file writes them.
const INDEX_ASSETS = new Set([...INDEX.matchAll(/(?:src|href)="(\/[^"#]*)"/g)].map(match => match[1]!));
// The client version the page's URLs may carry (the fixture serves index.html unstamped).
const CLIENT_VERSION = /<meta name="client-version" content="([^"]*)">/.exec(INDEX)![1]!;
const CATALOG = /^\/static\/i18n\/[a-z-]+\.json$/;
// Whether a request that reached the page's origin (its path and query, as sent) is application code.
function originLoadAllowed(url: string): boolean {
  if (url === '/' || url === '/favicon.ico' || /^\/test\/(?:transport|entry|links)\.js$/.test(url) || INDEX_ASSETS.has(url)) return true;
  const parsed = new URL(url, 'http://fixture');
  if (parsed.pathname + parsed.search !== url) return false;   // no dot segments or other rewriting
  const keys = [...parsed.searchParams.keys()];
  if (new Set(keys).size !== keys.length) return false;
  const query = (allowed: readonly string[]) => [...parsed.searchParams].every(([key, value]) => allowed.includes(key)
    && (key === 'v' ? value === CLIENT_VERSION : /^[0-9]{1,6}$/.test(value)));
  if (SHIPPED_MODULES.has(parsed.pathname)) return query(['v', 'attempt']);
  if (CATALOG.test(parsed.pathname)) return query(['v']);
  return false;
}

test('the origin allow-list names application code only', () => {
  for (const url of ['/', '/static/app.js', '/static/i18n.js?v=' + CLIENT_VERSION, '/static/i18n/fr.json',
    '/static/i18n/en.json?v=' + CLIENT_VERSION, '/static/flow-view.js?v=' + CLIENT_VERSION,
    `/static/projects.js?v=${CLIENT_VERSION}&attempt=3`, `/static/work-view.js?v=${CLIENT_VERSION}&attempt=1`]) {
    assert.equal(originLoadAllowed(url), true, url);
  }
  for (const url of ['/static/board.html', `/static/board.html?v=${CLIENT_VERSION}&session=alpha`, '/static/work-view.js?session=alpha',
    '/static/projects.js?v=other', `/static/work-view.js?v=${CLIENT_VERSION}&attempt=1&session=alpha`,
    `/static/work-view.js?v=${CLIENT_VERSION}&v=${CLIENT_VERSION}`, '/static/flow-view.js?attempt=alpha',
    '/static/flow-view.js/alpha', '/static/i18n/en.json?attempt=1', '/static/i18n/../board.html', '/static/sw.js',
    '/api/sessions', '/viewlib/marked.min.js', '/view/v2.f.capability/tmp/notes.md', '/ws', '/login', '/test/other.js']) {
    assert.equal(originLoadAllowed(url), false, url);
  }
  for (const module of SHIPPED_MODULES) assert.ok(fs.existsSync(path.join(ROOT, module.slice(1))), module);
});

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
// The storage prefix is 'adapter' unless the options name one (null: the option is left out).
const prefix = options.storagePrefix === undefined ? {storagePrefix: 'adapter'}
  : options.storagePrefix === null ? {} : {storagePrefix: options.storagePrefix};
globalThis.started = MeshUI.start({transport: testTransport.transport, ...prefix,
  unauthenticated: () => { globalThis.unauthenticatedCalls++; }});
globalThis.startOutcome = started.then(() => 'started', error => error?.name ?? String(error));
globalThis.startMessage = started.then(() => null, error => error?.message ?? null);
`;

// Bytes no UTF-8 decoder would round-trip.
const BINARY = [0, 255, 254, 128, 192, 193, 10, 13, 0, 200, 1, 2, 3, 0xc3, 0x28, 0xff];

// Facts owned by this adapter fixture, independently of the native registry. History admission
// carries neither a manual command nor observable-idle, terminal recovery or account authority.
const PIN_FEATURE_MATRIX = [
  ['claude', 'supported'], ['codex', 'supported'], ['fixture-history', 'supported'],
  ['fixture-unavailable', 'unavailable'], ['fixture-unknown', 'unknown'],
] as const;
const PIN_DECLARATIONS = {version: 1, clients: PIN_FEATURE_MATRIX.map(([name, support]) => ({name,
  activity: {idle_support: 'unavailable'}, terminal: {newline: 'ordinary', scroll_recovery: null},
  history: {support, manual_resume: null},
}))};

test('adapter pin declarations match the independent History feature matrix only', () => {
  const catalogue = parse(PIN_DECLARATIONS);
  assert.ok(catalogue);
  for (const [name, support] of PIN_FEATURE_MATRIX) {
    assert.equal(historySupported(catalogue, name), support === 'supported');
    assert.equal(idleObservable(catalogue, name), false);
    assert.equal(manualResume(catalogue, name, 'fixture-conv-0001'), null);
    assert.equal(newline(catalogue, {agent: {type: name}}), '\x1b\r');
    assert.equal(recovery(catalogue, {kind: 'mesh', agent: {type: name, foreground: true}}), null);
    assert.equal(catalogue.get(name)?.account, undefined);
  }
  assert.equal(historySupported(catalogue, 'not-advertised'), false);
});

// Routes, as page code: a listing with one session whose label needs multibyte characters split across
// the chunk boundaries, uploads, and a document description.
const ROUTES = `
const json = (value, status = 200) => new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json'}});
const listing = () => ({mesh: [{id: 'alpha', name: 'alpha', kind: 'mesh', created: 1234, pty_capabilities: ['acknowledged_input_v1'],
  cwd: '/tmp/alpha', pid: 7, label: 'Été ✓ alpha'}], external: [], home: '/tmp', now: Date.now() / 1000,
  management: {state: 'observed', sessions: []}, client_capabilities: ${JSON.stringify(PIN_DECLARATIONS)}});
const chunks = (value) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const parts = [];
  for (let at = 0; at < bytes.length; at += 5) parts.push(bytes.slice(at, at + 5));
  return MeshTestTransport.chunked(parts, {headers: {'Content-Type': 'application/json'}});
};
// A document description: a rendered page for .md, an inert image for .png.
const describeDoc = request => {
  const target = JSON.parse(new TextDecoder().decode(new Uint8Array(request.body))).target;
  const ext = target.slice(target.lastIndexOf('.'));
  return json({url: '/view/v2.f.capability' + target, target, kind: ext === '.png' ? 'image' : 'markdown', ext,
    sandbox: ext === '.png' ? null : 'allow-scripts', inert: ext === '.png'});
};
const routes = {
  '/api/sessions': () => chunks(listing()),
  '/api/dirs': () => json([]),
  '/api/history': () => json({sessions: [], full: true, gen: 't'}),
  '/api/upload': request => json({path: '/tmp/up/' + new URL(request.input, location.href).searchParams.get('name')}),
  '/api/view': describeDoc,
  '/api/update/notes': () => json({tag: 'v9.9.9', published: '2026-12-01T00:00:00Z', body: '# Notes\\n\\n![shot](https://github.com/a/b/raw/shot.png)',
    truncated: false, notes_url: 'https://github.com/example/mesh/releases/tag/v9.9.9'}),
};
// The listing also announces a release whose notes the host holds ("What's new").
const UPDATE = {status: 'available', latest: 'v9.9.9', security: false, notes: true, upgrade_command: 'mesh upgrade',
  notes_url: 'https://github.com/example/mesh/releases/tag/v9.9.9'};
`;

declare const testTransport: ReturnType<typeof createTestTransport>;
declare const testRoutes: Record<string, (request: RecordedRequest) => unknown>;
declare const startOutcome: Promise<string>;
declare const startMessage: Promise<string | null>;
declare const started: Promise<{dispose(): void; refresh(): Promise<void>}>;
declare function setPinCatalogue(value: unknown): void;
declare const MeshUI: {start(options: Record<string, unknown>): Promise<unknown>};
declare const unauthenticatedCalls: number;
declare const active: {conn?: {initializing: boolean}} | null;
declare function beginUpload(files: File[], destination: unknown): unknown;
declare function NO_DESTINATION(): unknown;
declare function find(id: string): {label?: string} | undefined;
declare function openSession(id: string): void;
declare function openWeb(target: string): Promise<void>;
declare function localMeshEffectsAllowed(): boolean;
declare function requestLocal(input: string, init?: RequestInit): Promise<Response>;
declare function openMeshDocumentTab(url: string): void;
declare function openExternalTab(url: string): void;
declare function setProjects(on: boolean): void;
declare function setLegacyProjects(on: boolean, temporary?: boolean): void;
declare function setFlow(on: boolean): Promise<void>;
declare function documentsSupported(): boolean;
declare function histCardHtml(d: Record<string, unknown>, live: unknown): string;
declare function liveOf(sid: string, agent?: string | null): unknown;
declare function pushSupported(): boolean;
declare function addPin(agent: string, id: string, label: string, guessed?: boolean, scope?: string): Promise<void> | void;
declare function renameSession(id: string, el: Element): void;
declare function loadHistory(fresh?: boolean): Promise<void>;
declare function histTitle(d: unknown): string;
declare const hist: {by: Map<string, unknown>};
declare function renderList(force?: boolean): void;
declare function removePin(agent: string, id: string, scope: string): Promise<void>;
declare function pinnedSessions(): {agent: string; id: string}[];
declare const inventoryPoller: unknown;
declare const pageSignals: unknown;
declare const store: {get(key: string, fallback: unknown): unknown};
declare const MeshTestLinks: {linkText(t: unknown, text: string): DocumentFragment};
declare function t(key: string): string;
declare const workController: unknown;
declare const MeshUpdateNotice: {render(root: HTMLElement, raw: unknown, t: unknown, store: unknown, language: string,
  request: unknown, documents?: boolean): void};

describe('transport adapter requests', {skip}, () => {
  let server: http.Server;
  let origin = '';
  let browser: Browser;
  let transportScript = '';
  let linksScript = '';   // the Projects view's text links (static/work-linkify.ts), for the page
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
    const links = await build({stdin: {contents: "import {linkText} from './static/work-linkify.ts'; globalThis.MeshTestLinks = {linkText};",
      resolveDir: ROOT, loader: 'ts'}, bundle: true, format: 'iife', target: 'es2022', write: false});
    linksScript = links.outputFiles[0]!.text;
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://fixture').pathname;
      reached.push(request.url ?? '');
      if (pathname === '/test/transport.js' || pathname === '/test/entry.js' || pathname === '/test/links.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(pathname === '/test/entry.js' ? ENTRY : pathname === '/test/links.js' ? linksScript : transportScript);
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

  // Anything that reached the fixture and is not application code (originLoadAllowed) bypassed the adapter.
  const assertNoBypass = (from: number) => {
    const bypassed = reached.slice(from).filter(url => !originLoadAllowed(url));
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
  // Waits until a request whose path is `pathname` reached the fixture since `from`.
  const reachedPath = async (pathname: string, from: number) => {
    const deadline = Date.now() + 10_000;
    const seen = () => reached.slice(from).some(url => new URL(url, 'http://fixture').pathname === pathname);
    while (!seen()) {
      assert.ok(Date.now() < deadline, `${pathname} was never loaded`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };

  for (const readOnly of [false, true]) {
    test(`workspace definitions use the ${readOnly ? 'output-only' : 'interactive'} adapter and its selection namespace`, async () => {
      const from = reached.length;
      const {page, errors} = await open(LAYOUTS[0], `
sessionStorage.setItem('mesh.selectedWorkspace','local-profile');
routes['/api/workspaces'] = () => json({revision:1,profiles:[{
  id:'adapter-profile', title:'Adapter profile', account:'', logo:'', theme:'light', sizeTakeover:'manual',
  work:{kind:'product',id:'product-a'}, overrides:[{session:{name:'alpha',created:1234}, linked:true}]
}]});
return {routes, documents:'unsupported', terminalMode:'${readOnly ? 'output-only' : 'interactive'}'};`);
      try {
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        const brand = page.locator('#workspace-menu-button');
        await brand.click();
        await page.getByRole('menuitemradio', {name:'Adapter profile'}).click();
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
        assert.deepEqual(await page.evaluate(() => [sessionStorage.getItem('mesh.selectedWorkspace'),
          sessionStorage.getItem('adapter.selectedWorkspace')]), ['local-profile','adapter-profile']);
        await page.reload();
        await page.waitForFunction(() => document.querySelector('.brand')?.textContent?.trim() === 'Adapter profile');
        assert.ok((await requests(page)).some(r => r.path === '/api/workspaces' && r.method === 'GET'));
        if (readOnly) {
          await brand.click();
          assert.equal(await page.locator('.workspace-switch-create').count(),0);
          assert.equal((await requests(page)).some(r => r.path === '/api/projects/v1' ||
            (r.path === '/api/work/v1' && JSON.parse(new TextDecoder().decode(new Uint8Array(r.body!))).op === 'sessions-of') ||
            (r.path === '/api/workspaces' && r.method !== 'GET')),false);
        }
        assert.deepEqual(errors, []);
        assertNoBypass(from);
      } finally { await page.context().close(); }
    });
  }

  for (const layout of LAYOUTS) {
    test(`${layout.name}: pin declarations qualify new offers without discarding stored pins`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const legacy = {agent: 'claude', id: 'legacy-conv-0001'};
      const {page, errors} = await open(layout, `
localStorage.setItem('adapter.pinnedSessions', JSON.stringify(${JSON.stringify([legacy])}));
let catalogue;
globalThis.setPinCatalogue = value => { catalogue = value; };
routes['/api/sessions'] = () => { const body = listing(); delete body.client_capabilities;
  if (catalogue !== undefined) body.client_capabilities = catalogue;
  return json(body); };
return {routes, documents: 'unsupported'};`);
      try {
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        assert.deepEqual(await page.evaluate(() => pinnedSessions()), [{...legacy, scope: 'device'}]);
        const stored = await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions'));
        await page.evaluate(() => addPin('fixture-history', 'fixture-conv-0001', 'unadvertised', false, 'device'));
        assert.equal(await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions')), stored,
          'missing metadata permits reading saved pins but does not offer a new one');
        await page.evaluate(async declarations => { setPinCatalogue(declarations); await (await started).refresh(); }, PIN_DECLARATIONS);
        await page.evaluate(() => addPin('fixture-history', 'fixture-conv-0001', 'transient label', false, 'device'));
        assert.deepEqual(await page.evaluate(() => pinnedSessions()), [
          {agent: 'fixture-history', id: 'fixture-conv-0001', scope: 'device'}, {...legacy, scope: 'device'},
        ]);
        for (const agent of ['fixture-unavailable', 'fixture-unknown', 'not-advertised']) {
          await page.evaluate(agent => addPin(agent, 'fixture-other-0001', agent, false, 'device'), agent);
        }
        const accepted = await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions'));
        assert.deepEqual(JSON.parse(accepted!), [{agent: 'fixture-history', id: 'fixture-conv-0001'}, legacy],
          'only declared support can create a pin, and adapter storage keeps identities only');
        await page.evaluate(async () => { setPinCatalogue({version: 2, clients: []}); await (await started).refresh(); });
        await page.evaluate(() => addPin('fixture-history', 'fixture-other-0001', 'malformed metadata', false, 'device'));
        assert.equal(await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions')), accepted,
          'malformed metadata neither creates offers nor erases accepted stored identities');
        assert.equal((await page.evaluate(() => pinnedSessions())).length, 2);
        assertNoBypass(from);
        assert.deepEqual(errors, []);
      } finally { await page.context().close(); }
    });

    test(`${layout.name}: workflows use the adapter; terminals open through it; documents are reported, not opened`, {timeout: 60_000}, async () => {
      const from = reached.length;
      const {page, errors, sockets} = await open(layout, `return {routes, documents: 'unsupported'};`);
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      const status = page.locator('#transport-status');
      assert.equal(await status.getAttribute('data-state'), 'connected');
      assert.equal((await status.textContent())?.trim(), en['transport.status.connected']);
      assert.equal(await status.getAttribute('role'), 'status');
      const statusBox = await status.boundingBox();
      assert.ok(statusBox && statusBox.x >= 0 && statusBox.y >= 0
        && statusBox.x + statusBox.width <= layout.options.viewport.width
        && statusBox.y + statusBox.height <= layout.options.viewport.height,
      `${layout.name}: connection status fits the viewport`);
      // The listing arrived through the adapter, its body read in 5-byte chunks.
      assert.equal(await page.evaluate(() => find('alpha')?.label), 'Été ✓ alpha');
      const listed = (await requests(page)).filter(request => request.path.startsWith('/api/sessions'));
      assert.ok(listed.length >= 1 && listed.every(request => request.outcome === 'response' && request.status === 200));

      // A terminal: the pane opens it through the adapter (the channel stays connecting); no socket anywhere.
      await page.evaluate(() => openSession('alpha'));
      // Once the pane tried to connect, no socket opened, in the page or at the fixture.
      await page.waitForFunction(() => active?.conn && !active.conn.initializing);
      await page.waitForTimeout(500);
      assert.deepEqual(sockets, [], 'no WebSocket in the page');
      assert.deepEqual(upgrades, [], 'no WebSocket reaches the page origin');
      const specs = await page.evaluate(() => testTransport.terminals.map(terminal => JSON.parse(JSON.stringify(terminal.spec))));
      assert.equal(specs.length, 1, 'one channel, through the adapter');
      assert.deepEqual({...specs[0], rows: undefined, cols: undefined, inputAck: {...specs[0].inputAck, id: undefined}},
        {name: 'alpha', rows: undefined, cols: undefined, created: 1234, inputAck: {version: 1, created: 1234, id: undefined}});
      assert.ok(specs[0].rows > 0 && specs[0].cols > 0 && /^\S+$/.test(specs[0].inputAck.id));

      // A binary upload: the adapter receives the File's bytes unchanged. The terminal never opened and no pane offers an
      // upload destination, so the UI's upload (beginUpload) is started for a destination that inserts nothing.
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

    // The local mesh keeps its pins with their labels and marks under "mesh"; another adapter keeps {agent, id}
    // and rewrites what it reads. Without a prefix of its own it would strip the local pins: start() refuses it
    // before any effect, and calls nothing of the adapter.
    for (const [label, prefix] of [['left out', 'null'], ['"mesh"', "'mesh'"]] as const) {
      test(`${layout.name}: another adapter with the storage prefix ${label} is refused and leaves the local pins unchanged`, async () => {
        const from = reached.length;
        const pins = JSON.stringify([{agent: 'claude', id: 'localconv-0001', label: 'Local label', guessed: true},
          {agent: 'codex', id: 'localconv-0002', label: 'Second local label'}]);
        const {page, errors} = await open(layout, `localStorage.setItem('mesh.pinnedSessions', ${JSON.stringify(pins)});
return {routes, storagePrefix: ${prefix}};`);
        assert.equal(await page.evaluate(() => startOutcome), 'TransportUnavailableError');
        assert.match(await page.evaluate(() => startMessage) ?? '', /storagePrefix of its own/);
        assert.equal(await page.evaluate(() => localStorage.getItem('mesh.pinnedSessions')), pins);
        assert.deepEqual(await page.evaluate(() => testTransport.events), []);
        assert.deepEqual(await requests(page), []);
        assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
        assertNoBypass(from);
        assert.deepEqual(errors, []);
        await page.context().close();
      });
    }

    test(`${layout.name}: an adapter that cannot open leaves the page unavailable and sends nothing`, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, openFails: true};`);
      assert.equal(await page.evaluate(() => startOutcome), 'TransportUnavailableError');
      const banner = page.locator('#transport-unavailable');
      await banner.waitFor();
      assert.equal(await banner.textContent(), en['transport.unavailable']);
      assert.equal(await banner.getAttribute('role'), 'alert');
      assert.equal(await page.locator('#transport-status').isVisible(), false);
      assert.ok(!(await banner.textContent())?.includes('open refused by the test'), 'transport error details stay out of the DOM');
      assert.deepEqual(await requests(page), []);
      assert.deepEqual(await page.evaluate(() => testTransport.events), ['subscribe', 'open', 'unsubscribe', 'dispose']);
      assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
      // A later action is refused by the page itself, before the adapter.
      await assert.rejects(page.evaluate(() => requestLocal('/api/dirs')));
      assert.deepEqual(await requests(page), []);
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: an open() still pending lets nothing happen`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, openHeld: true};`);
      await page.waitForFunction(() => testTransport.events.includes('open'));
      await page.waitForTimeout(1_000);
      assert.equal(await page.locator('#transport-status').isVisible(), true);
      assert.equal(await page.locator('#transport-status').getAttribute('data-state'), 'connecting');
      assert.equal((await page.locator('#transport-status').textContent())?.trim(), en['transport.status.connecting']);
      assert.match(await page.evaluate(() => MeshUI.start({transport: testTransport.transport, storagePrefix: 'adapter'})
        .then(() => '', error => String(error))), /Mesh already started/);
      assert.equal(await page.locator('#transport-status').getAttribute('data-state'), 'connecting');
      assert.equal(await page.locator('#transport-status').isVisible(), true);
      assert.equal(await page.evaluate(() => Promise.race([startOutcome, new Promise(resolve => setTimeout(() => resolve('pending'), 50))])), 'pending');
      assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
      // A request asked for now is refused by the page itself: the adapter never sees it.
      await assert.rejects(page.evaluate(() => requestLocal('/api/dirs')));
      assert.deepEqual(await requests(page), []);
      assert.deepEqual(await page.evaluate(() => testTransport.events), ['subscribe', 'open']);
      await page.evaluate(() => testTransport.releaseOpen());
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      assert.ok((await requests(page)).some(request => request.path.startsWith('/api/sessions')), 'the listing starts once open() resolved');
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: unavailable during a pending open() replaces connecting immediately`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, openHeld: true};`);
      await page.waitForFunction(() => testTransport.events.includes('open'));
      await page.evaluate(() => testTransport.becomeUnavailable());
      const banner = page.locator('#transport-unavailable');
      await banner.waitFor();
      assert.equal(await banner.textContent(), en['transport.unavailable']);
      assert.equal(await page.locator('#transport-status').isVisible(), false);
      assert.deepEqual(await page.evaluate(() => testTransport.events),
        ['subscribe', 'open', 'unavailable', 'unsubscribe', 'dispose']);
      assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
      assert.deepEqual(await requests(page), []);
      await page.evaluate(() => testTransport.releaseOpen());
      assert.equal(await page.evaluate(() => startOutcome), 'TransportUnavailableError');
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: unavailable while subscribing or during the first listing: start() rejects`, {timeout: 30_000}, async () => {
      const from = reached.length;
      // The adapter reports itself gone before onUnavailable returns: open() is never called, the
      // subscription is released, then the adapter is disposed.
      {
        const {page, errors} = await open(layout, `return {routes, unavailableOnSubscribe: true};`);
        assert.equal(await page.evaluate(() => startOutcome), 'TransportUnavailableError');
        assert.equal(await page.locator('#transport-status').isVisible(), false);
        assert.deepEqual(await page.evaluate(() => testTransport.events), ['subscribe', 'unavailable', 'unsubscribe', 'dispose']);
        await page.locator('#transport-unavailable').waitFor();
        assert.deepEqual(await requests(page), []);
        assert.deepEqual(errors, []);
        await page.context().close();
      }
      // onUnavailable throws: the page fails closed as when open() fails, and the adapter is disposed once.
      {
        const {page, errors} = await open(layout, `return {routes, subscribeThrows: true};`);
        assert.deepEqual(await page.evaluate(() => started.then(() => null, error => [error?.name, error?.cause?.message])),
          ['TransportUnavailableError', 'subscribe refused by the test']);
        assert.deepEqual(await page.evaluate(() => testTransport.events), ['subscribe', 'dispose']);
        const banner = page.locator('#transport-unavailable');
        await banner.waitFor();
        assert.equal(await banner.textContent(), en['transport.unavailable']);
        assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
        await assert.rejects(page.evaluate(() => requestLocal('/api/dirs')));
        assert.deepEqual(await requests(page), []);
        assert.deepEqual(errors, []);
        await page.context().close();
      }
      // Gone at the dictation's first request, before request() returned: start() rejects, and neither the
      // listing's poller nor the page-signal watchers start on the disposed page.
      {
        const {page, errors} = await open(layout, `return {routes, unavailableOnRequest: '/api/transcribe/config'};`);
        assert.equal(await page.evaluate(() => startOutcome), 'TransportUnavailableError');
        await page.locator('#transport-unavailable').waitFor();
        assert.deepEqual(await page.evaluate(() => testTransport.events),
          ['subscribe', 'open', 'opened', 'unavailable', 'unsubscribe', 'dispose', 'refused /api/transcribe/config']);
        await page.waitForTimeout(500);
        assert.deepEqual(await page.evaluate(() => [inventoryPoller, pageSignals]), [null, null]);
        // What had started before (the page's configuration) was aborted by the disposal; no listing was asked.
        const sent = await requests(page);
        assert.ok(sent.every(request => request.outcome === 'aborted' && !request.path.startsWith('/api/sessions')), JSON.stringify(sent));
        assert.deepEqual(errors, []);
        await page.context().close();
      }
      // Gone while the first listing is held: start() rejects instead of resolving.
      {
        const {page, errors} = await open(layout, `routes['/api/sessions'] = () => new Promise(() => {});\nreturn {routes};`);
        await page.waitForFunction(() => testTransport.requests.some(request => request.path.startsWith('/api/sessions')));
        assert.equal(await page.locator('#transport-status').getAttribute('data-state'), 'connected');
        assert.equal(await page.locator('#transport-status').isVisible(), true);
        await page.evaluate(() => testTransport.becomeUnavailable('gone'));
        assert.equal(await page.evaluate(() => startOutcome), 'TransportUnavailableError');
        await page.locator('#transport-unavailable').waitFor();
        assert.deepEqual((await page.evaluate(() => testTransport.events)).slice(-3), ['unavailable', 'unsubscribe', 'dispose']);
        assert.deepEqual(errors, []);
        await page.context().close();
      }
      assertNoBypass(from);
    });

    test(`${layout.name}: update notes, the Projects document panel and new tabs load nothing from the page's origin`, {timeout: 60_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `routes['/api/sessions'] = () => new Response(JSON.stringify({...listing(), update: UPDATE}), {headers: {'Content-Type': 'application/json'}});
return {routes, documents: 'unsupported'};`);
      const popups: string[] = [];
      page.context().on('page', popup => popups.push(popup.url()));
      assert.equal(await page.evaluate(() => startOutcome), 'started');

      // A mesh document in a new tab: refused with the message, no tab.
      await page.evaluate(() => openMeshDocumentTab('/view/v2.f.capability/tmp/notes.md'));
      await page.waitForFunction(text => document.querySelector('#flash')?.textContent === text, en['transport.documentsUnsupported']);

      // The update notice: shown, with the release link but without "What's new" (its dialog loads the
      // Markdown libraries and the notes' images from the page's origin).
      const notice = page.locator('#update-notice');
      await notice.waitFor({state: 'visible'});
      for (const button of await page.locator('#update-notice .update-notice-whatsnew').all()) await button.click();
      assert.equal(await page.locator('#update-notice .update-notice-whatsnew').count(), 0, 'no "What\'s new" under documents unsupported');
      assert.equal(await page.locator('dialog.update-notes').count(), 0);
      // Even a notice drawn as if documents were supported never loads the Markdown libraries: the notes
      // are read through the adapter, and the dialog reports that it cannot show them.
      await page.evaluate(() => {
        const root = document.createElement('div');
        root.id = 'forced-notice';
        document.body.append(root);
        MeshUpdateNotice.render(root, {status: 'available', latest: 'v9.9.9', security: false, notes: true, upgrade_command: 'x',
          notes_url: 'https://github.com/example/mesh/releases/tag/v9.9.9'}, t, null, 'en', requestLocal, true);
      });
      await page.locator('#forced-notice .update-notice-whatsnew').click();
      await page.locator('dialog.update-notes .update-notes-status[role=alert]').waitFor();
      assert.ok((await requests(page)).some(request => request.path === '/api/update/notes' && request.outcome === 'response'));
      assert.equal(await page.locator('dialog.update-notes img').count(), 0);
      await page.keyboard.press('Escape');

      // The Projects view's document panel: a document reference shows the notice; no /view request, frame,
      // image or new-tab link.
      await page.evaluate(() => setProjects(true));
      await page.waitForFunction(() => workController);
      const viewsBefore = (await requests(page)).filter(request => request.path === '/api/view').length;
      for (const target of ['/tmp/notes.md', '/tmp/pic.png']) {
        await page.evaluate(target => {
          const link = document.createElement('a');
          link.href = '#';
          link.dataset.docPath = target;
          link.className = 'test-doc-link';
          link.textContent = target;
          document.querySelector('#work-root')!.append(link);
        }, target);
        await page.locator(`a.test-doc-link[data-doc-path="${target}"]`).click();
        const panel = page.locator('.work-doc-panel');
        await panel.locator('.transport-unsupported').waitFor();
        assert.equal(await panel.locator('.transport-unsupported').textContent(), en['transport.documentsUnsupported']);
        assert.equal(await panel.locator('iframe, img').count(), 0);
        assert.equal(await panel.locator('.work-doc-newtab').getAttribute('href'), null);
        assert.equal(await panel.locator('.work-doc-newtab').isVisible(), false);
        await panel.locator('.work-doc-close').click();
      }
      assert.equal((await requests(page)).filter(request => request.path === '/api/view').length, viewsBefore);
      await page.waitForTimeout(500);
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('iframe, img')]
        .map(node => node.getAttribute('src')).filter(src => src && !src.startsWith('data:'))), []);
      assert.deepEqual(popups, [], 'no new tab');
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: the Projects and flow modules load from the page's origin as application code`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, documents: 'unsupported'};`);
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      // The legacy Projects view imports /static/projects.js, the flow view /static/flow-view.js: both are
      // checked by assertNoBypass against the named list, their queries included.
      await page.evaluate(() => { setProjects(true); setLegacyProjects(true, true); });
      await reachedPath('/static/projects.js', from);
      await page.evaluate(() => { void setFlow(true); });
      await reachedPath('/static/flow-view.js', from);
      await page.waitForTimeout(500);
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: capabilities changed by the adapter after start open nothing from the page's origin`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, documents: 'unsupported', push: false, mutableCapabilities: true};`);
      const popups: string[] = [];
      page.context().on('page', popup => popups.push(popup.url()));
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      await page.evaluate(() => {
        const capabilities = testTransport.transport.capabilities as {documents: string; push: boolean};
        capabilities.documents = 'same-origin';
        capabilities.push = true;
      });
      assert.equal(await page.evaluate(() => testTransport.transport.capabilities.documents), 'same-origin');
      assert.equal(await page.evaluate(() => documentsSupported()), false);
      assert.equal(await page.evaluate(() => pushSupported()), false);
      await page.evaluate(() => openMeshDocumentTab('/view/v2.f.capability/tmp/notes.md'));
      await page.waitForFunction(text => document.querySelector('#flash')?.textContent === text, en['transport.documentsUnsupported']);
      await page.evaluate(() => openWeb('/tmp/notes.md'));
      await page.locator('.transport-unsupported').first().waitFor();
      await page.waitForTimeout(500);
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('iframe, img')]
        .map(node => node.getAttribute('src')).filter(src => src && !src.startsWith('data:'))), []);
      assert.deepEqual(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(list => list.length)), 0);
      assert.deepEqual(popups, [], 'no new tab');
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: pin order persists through reorder, cleanup and reload`, {timeout: 60_000}, async () => {
      const from = reached.length;
      const ids = ['order-alpha-0001', 'order-beta-0001', 'order-gamma-0001'];
      const {page, errors} = await open(layout, `
if (!localStorage.getItem('adapter.pinnedSessions')) localStorage.setItem('adapter.pinnedSessions',
  JSON.stringify(${JSON.stringify(ids)}.map(id => ({agent: 'claude', id}))));
return {routes, documents: 'unsupported'};`);
      try {
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        if (layout.name === 'phone') await page.locator('#btn-menu').click();
        const rows = page.locator('.pinned-sessions .pin-row');
        const visibleOrder = () => rows.locator('.name').allTextContents();
        await rows.first().waitFor();
        assert.deepEqual(await visibleOrder(), ids);
        const dropLastFirst = async () => {
          const source = rows.nth(2).locator('.pin-open');
          await source.evaluate(async el => {
            await Promise.all(el.closest('#side')!.getAnimations().map(animation => animation.finished.catch(() => {})));
          });
          const start = await source.boundingBox(), target = await rows.first().boundingBox();
          assert.ok(start && target);
          await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
          await page.mouse.down();
          await page.mouse.move(start.x + start.width / 2, start.y - 12, {steps: 3});
          await page.mouse.move(target.x + target.width / 2, target.y + target.height / 10, {steps: 8});
          await page.mouse.up();
        };
        await dropLastFirst();
        assert.deepEqual(await visibleOrder(), [ids[2], ids[0], ids[1]], 'drop updates the rendered order');
        await page.evaluate(() => renderList(true));
        assert.deepEqual(await visibleOrder(), [ids[2], ids[0], ids[1]], 'redraw reads the same backing store');
        assert.deepEqual(JSON.parse((await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1')))!),
          [ids[2], ids[0], ids[1]].map(id => 'claude:' + id), 'rank preferences use the same persistent prefix as pins');
        await page.reload();
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        if (layout.name === 'phone') await page.locator('#btn-menu').click();
        await rows.first().waitFor();
        assert.deepEqual(await visibleOrder(), [ids[2], ids[0], ids[1]], 'the committed drop survives reload');
        await page.evaluate(id => removePin('claude', id, 'device'), ids[0]!);
        await page.evaluate(id => addPin('claude', id, id, false, 'device'), ids[0]!);
        assert.deepEqual(await visibleOrder(), [ids[0], ids[2], ids[1]], 're-pinning clears the old stored rank');
        assert.deepEqual(JSON.parse((await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1')))!),
          [ids[2], ids[1]].map(id => 'claude:' + id), 'cleanup updates the same persistent rank');
        await page.reload();
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        if (layout.name === 'phone') await page.locator('#btn-menu').click();
        await rows.first().waitFor();
        assert.deepEqual(await visibleOrder(), [ids[0], ids[2], ids[1]], 're-pin placement survives reload');
        const retained = await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1'));
        await page.evaluate(() => {
          const original = Storage.prototype.setItem;
          Storage.prototype.setItem = function (name, value) {
            if (name === 'adapter.pinOrder.v1') {
              throw new DOMException('fixture rank storage full', 'QuotaExceededError');
            }
            return original.call(this, name, value);
          };
        });
        await dropLastFirst();
        assert.deepEqual(await visibleOrder(), [ids[0], ids[2], ids[1]], 'a rejected write keeps the initial order');
        assert.equal(await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1')), retained);
        assert.equal(await page.locator('#flash').innerText(), en['pins.storageUnavailable']);
        assertNoBypass(from);
        assert.deepEqual(errors, []);
      } finally { await page.context().close(); }
    });

    for (const cleanup of ['remove and add', 'add', 'external update']) {
      test(`${layout.name}: custom pin ${cleanup} survives rank cleanup failure`, {timeout: 60_000}, async () => {
        const from = reached.length;
        const ids = ['cleanup-alpha-0001', 'cleanup-beta-0001', 'cleanup-gamma-0001'];
        const initial = cleanup === 'add' ? [ids[1], ids[2]] : ids;
        const {page, errors} = await open(layout, `
if (!localStorage.getItem('adapter.pinnedSessions')) {
  localStorage.setItem('adapter.pinnedSessions', JSON.stringify(${JSON.stringify(initial)}.map(id => ({agent: 'claude', id}))));
  localStorage.setItem('adapter.pinOrder.v1', JSON.stringify(${JSON.stringify([ids[2], ids[0], ids[1]].map(id => 'claude:' + id))}));
}
return {routes, documents: 'unsupported'};`);
        try {
          assert.equal(await page.evaluate(() => startOutcome), 'started');
          if (layout.name === 'phone') await page.locator('#btn-menu').click();
          const rows = page.locator('.pinned-sessions .pin-row');
          const visibleOrder = () => rows.locator('.name').allTextContents();
          await rows.first().waitFor();
          const retained = await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1'));
          await page.evaluate(() => {
            const original = Storage.prototype.setItem;
            globalThis.restoreRankStorage = () => { Storage.prototype.setItem = original; };
            Storage.prototype.setItem = function (name, value) {
              if (name === 'adapter.pinOrder.v1') throw new DOMException('fixture rank storage full', 'QuotaExceededError');
              return original.call(this, name, value);
            };
          });
          if (cleanup !== 'add') {
            await page.evaluate(id => removePin('claude', id, 'device'), ids[0]!);
            assert.deepEqual(await visibleOrder(), [ids[2], ids[1]], 'removal preserves the surviving order');
          }
          await page.evaluate(id => addPin('claude', id, id, false, 'device'), ids[0]!);
          assert.deepEqual(await visibleOrder(), [ids[0], ids[2], ids[1]], 'accepted re-pin appears first despite failed rank cleanup');
          await page.evaluate(() => renderList(true));
          assert.deepEqual(await visibleOrder(), [ids[0], ids[2], ids[1]], 'redraw retains the cleaned page-local rank');
          await page.evaluate(id => removePin('claude', id, 'device'), ids[2]!);
          await page.evaluate(id => addPin('claude', id, id, false, 'device'), ids[2]!);
          assert.deepEqual(await visibleOrder(), [ids[2], ids[0], ids[1]], 'successive cleanup failures accumulate');
          assert.equal(await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1')), retained);
          const moveFirstDown = async () => {
            await rows.first().locator('.pin-open').focus();
            await page.keyboard.press('Space');
            await page.keyboard.press('ArrowDown');
            await page.keyboard.press('Enter');
          };
          await moveFirstDown();
          assert.deepEqual(await visibleOrder(), [ids[2], ids[0], ids[1]], 'failed explicit reorder preserves the initial fallback order');
          assert.equal(await page.locator('#flash').innerText(), en['pins.storageUnavailable']);
          await page.evaluate(() => globalThis.restoreRankStorage());
          if (cleanup === 'add') {
            await page.evaluate(id => removePin('claude', id, 'device'), ids[1]!);
            await page.evaluate(id => addPin('claude', id, id, false, 'device'), ids[1]!);
            assert.deepEqual(await visibleOrder(), [ids[1], ids[2], ids[0]], 'successful cleanup persists all prior page-local removals');
            assert.deepEqual(JSON.parse((await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1')))!), []);
          }
          if (cleanup !== 'remove and add') {
            // External redraws wait while the pinned session button keeps focus.
            await page.locator('#filter').focus();
            await page.evaluate(order => {
              localStorage.setItem('adapter.pinOrder.v1', JSON.stringify(order));
              window.dispatchEvent(new StorageEvent('storage', {key: 'adapter.pinOrder.v1'}));
            }, [ids[1], ids[2], ids[0]].map(id => 'claude:' + id));
            await page.waitForFunction(order => JSON.stringify([...document.querySelectorAll('.pinned-sessions .pin-row .name')]
              .map(row => row.textContent)) === JSON.stringify(order), [ids[1], ids[2], ids[0]]);
            assert.deepEqual(await visibleOrder(), [ids[1], ids[2], ids[0]], 'an external rank notification supersedes page-local cleanup');
            await page.evaluate(order => {
              localStorage.setItem('adapter.pinOrder.v1', JSON.stringify(order));
              window.dispatchEvent(new StorageEvent('storage', {key: 'adapter.pinOrder.v1'}));
            }, [ids[2], ids[0], ids[1]].map(id => 'claude:' + id));
            await page.waitForFunction(order => JSON.stringify([...document.querySelectorAll('.pinned-sessions .pin-row .name')]
              .map(row => row.textContent)) === JSON.stringify(order), [ids[2], ids[0], ids[1]]);
          }
          await moveFirstDown();
          assert.deepEqual(await visibleOrder(), [ids[0], ids[2], ids[1]], 'successful reorder replaces the fallback');
          assert.deepEqual(JSON.parse((await page.evaluate(() => localStorage.getItem('adapter.pinOrder.v1')))!),
            [ids[0], ids[2], ids[1]].map(id => 'claude:' + id));
          await page.reload();
          assert.equal(await page.evaluate(() => startOutcome), 'started');
          if (layout.name === 'phone') await page.locator('#btn-menu').click();
          await rows.first().waitFor();
          assert.deepEqual(await visibleOrder(), [ids[0], ids[2], ids[1]], 'recovered persistent order survives reload');
          assertNoBypass(from);
          assert.deepEqual(errors, []);
        } finally { await page.context().close(); }
      });
    }

    test(`${layout.name}: nothing from the listing, sessions or documents is kept in the browser or the URL; pins use the storage prefix`, {timeout: 60_000}, async () => {
      const from = reached.length;
      // Distinctive names, searched for in every key and value (and in their decoded forms): any of them
      // stored or in the URL came from the listing, a session or a document.
      // Stored device pins keep only {agent, id}: a session's label, its new name and a History title are listing data.
      const SECRETS = ['zqsessa', 'zqsessb', 'ZQLABELA', 'ZQLABELB', 'ZQRENAMED', 'ZQHISTTITLE', 'ZQLEGACY', 'zqacctname', 'zqdira', 'zqdirb',
        'zqfoldername', 'zqdocdir', 'zqnotes', 'v9.9.9'];
      const {page, errors} = await open(layout, `let renamed = false;
routes['/api/sessions'] = () => json({...listing(), home: '/tmp', folders: ['zqfoldername'], update: UPDATE, mesh: [
  {id: 'zqsessa', name: 'zqsessa', kind: 'mesh', created: 1300, cwd: '/tmp/zqdira', pid: 8, label: renamed ? 'ZQRENAMED' : 'ZQLABELA',
    agent: {type: 'claude', session_id: 'pinconv-0001', status: 'idle'}},
  {id: 'zqsessb', name: 'zqsessb', kind: 'mesh', created: 1400, cwd: '/tmp/zqdirb', pid: 9, label: 'ZQLABELB', account: 'zqacctname', folder: 'zqfoldername'},
]});
routes['/api/organize'] = () => { renamed = true; return json({sessions: {zqsessa: {label: 'ZQRENAMED'}}}); };
routes['/api/history'] = () => json({sessions: [{agent: 'codex', id: 'histconv-0001', title: 'ZQHISTTITLE', updated: 100}], gone: [], full: true, gen: 't'});
// A pin an earlier version stored with its label and mark: read and rewritten as {agent, id}.
localStorage.setItem('adapter.pinnedSessions', JSON.stringify([{agent: 'claude', id: 'legacyconv-0001', label: 'ZQLEGACY', guessed: true}]));
return {routes, documents: 'unsupported'};`);
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      await page.waitForFunction(() => find('zqsessb')?.label === 'ZQLABELB');
      // The pin stored with a label is rewritten as soon as the list has read it.
      assert.equal(await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions')), JSON.stringify([{agent: 'claude', id: 'legacyconv-0001'}]));
      // A pin stored with a label later (by another page using the same storagePrefix) is rewritten at the next read.
      await page.evaluate(() => localStorage.setItem('adapter.pinnedSessions', JSON.stringify([{agent: 'claude', id: 'legacyconv-0001', label: 'ZQLEGACY', guessed: true}])));
      assert.deepEqual(await page.evaluate(() => pinnedSessions()), [{agent: 'claude', id: 'legacyconv-0001', scope: 'device'}]);
      assert.equal(await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions')), JSON.stringify([{agent: 'claude', id: 'legacyconv-0001'}]));
      // The account is shown with its colour, the folder can be folded, two sessions and a document are opened.
      await page.locator('.account-badge', {hasText: 'zqacctname'}).first().waitFor({state: 'attached'});
      await page.evaluate(() => openSession('zqsessa'));
      await page.evaluate(() => openSession('zqsessb'));
      await page.evaluate(() => openWeb('/tmp/zqdocdir/zqnotes.md'));
      await page.locator('.transport-unsupported').first().waitFor();
      await page.evaluate(() => (document.querySelector('.group[data-group*="zqfoldername"]') as HTMLElement | null)?.click());
      await page.evaluate(() => started.then(control => control.refresh()));
      await page.evaluate(() => addPin('claude', 'pinned-session-0001', 'my pin', false, 'device'));
      // A live session pinned from its menu (with its label), then renamed from the list.
      await page.evaluate(() => addPin('claude', 'pinconv-0001', find('zqsessa')!.label!, false, 'device'));
      await page.evaluate(() => {
        renameSession('zqsessa', document.querySelector('#list .item[data-id="zqsessa"] .name')!);
        const input = document.querySelector('#list input.rename') as HTMLInputElement;
        input.value = 'ZQRENAMED';
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
      });
      await page.waitForFunction(() => find('zqsessa')?.label === 'ZQRENAMED');
      await page.waitForFunction(() => document.querySelector('.pinned-sessions')?.textContent?.includes('ZQRENAMED'));
      assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions')!)),
        [{agent: 'claude', id: 'pinconv-0001'}, {agent: 'claude', id: 'pinned-session-0001'}, {agent: 'claude', id: 'legacyconv-0001'}]);
      // A History conversation pinned from its card, with its title.
      await page.evaluate(() => loadHistory(true));
      await page.evaluate(() => addPin('codex', 'histconv-0001', histTitle(hist.by.get('h:codex:histconv-0001')!), false, 'device'));
      // The labels shown come from the page's memory: the renamed session, the History title, else the id.
      await page.waitForFunction(() => document.querySelector('.pinned-sessions')?.textContent?.includes('ZQHISTTITLE'));
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.pinned-sessions .pin-row .name')].map(node => node.textContent)),
        ['ZQHISTTITLE', 'ZQRENAMED', 'pinned-session-0001', 'legacyconv-0001']);
      // The update notice the listing announced, closed: the release it names is the listing's too.
      await page.evaluate(() => (document.querySelector('#update-notice .update-notice-close') as HTMLElement).click());
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.meshStorage), 'memory');
      // Preconditions: the page holds these names in its memory, so a write of them would have been seen.
      const memory = await page.evaluate(() => JSON.stringify(['workspace.v2', 'layout', 'seen', 'account-colors.v1', 'folded']
        .map(key => store.get(key, null))));
      for (const name of ['zqnotes', 'zqsessb', 'zqacctname', 'zqfoldername']) assert.ok(memory.includes(name), `${name} is in the page's memory`);
      const kept = await page.evaluate(async () => {
        const entries = (storage: Storage) => Object.keys(storage).map(key => [key, storage.getItem(key)]);
        const databases = [];
        for (const {name} of await indexedDB.databases()) {
          const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open(name!); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
          for (const store of db.objectStoreNames) {
            const all = await new Promise<unknown[]>(resolve => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => resolve(r.result); });
            databases.push([name, store, all]);
          }
          db.close();
        }
        return {local: entries(localStorage), session: entries(sessionStorage), databases, caches: await caches.keys(),
          href: location.href, state: history.state, length: history.length};
      });
      const text = JSON.stringify(kept);
      for (const variant of [text, decodeURIComponent(text)]) {
        for (const name of SECRETS) assert.ok(!variant.toLowerCase().includes(name.toLowerCase()), `${name} is not kept: ${variant}`);
      }
      assert.equal(new URL(kept.href).hash, '', 'no fragment');
      const stored = Object.fromEntries(kept.local) as Record<string, string>;
      assert.equal(stored['adapter.knownSessions'], undefined, 'the listing is not cached');
      assert.equal(stored['mesh.pinnedSessions'], undefined);
      assert.deepEqual(JSON.parse(stored['adapter.pinnedSessions']!), [{agent: 'codex', id: 'histconv-0001'},
        {agent: 'claude', id: 'pinconv-0001'}, {agent: 'claude', id: 'pinned-session-0001'}, {agent: 'claude', id: 'legacyconv-0001'}]);
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: a Projects text link to the page's own origin stays text when documents are unsupported`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, documents: 'unsupported'};`);
      const popups: string[] = [];
      page.context().on('page', popup => popups.push(popup.url()));
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      await page.addScriptTag({url: '/test/links.js'});
      const own = `${origin}view/v2.f.capability/tmp/notes.md`;
      const rendered = await page.evaluate(own => {
        const root = document.createElement('p');
        root.id = 'test-links';
        root.style.cssText = 'position: fixed; inset: 0 auto auto 0; z-index: 2147483647; background: white; font-size: 16px';
        root.append(MeshTestLinks.linkText(t, `see ${own} and https://example.com/release`));
        document.body.append(root);
        return {links: [...root.querySelectorAll('a')].map(link => link.href), text: root.textContent};
      }, own);
      assert.deepEqual(rendered.links, ['https://example.com/release'], 'only the external link is a link');
      assert.equal(rendered.text, `see ${own} and https://example.com/release`, 'the own-origin URL stays as text');
      await page.locator('#test-links > *', {hasText: own}).first().click();
      // A terminal's web link to the page's own origin is refused too (static/app.js, openExternalTab).
      await page.evaluate(own => openExternalTab(own), own);
      await page.waitForFunction(text => document.querySelector('#flash')?.textContent === text, en['transport.documentsUnsupported']);
      await page.waitForTimeout(300);
      assert.deepEqual(popups, [], 'no new tab');
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: an adapter whose capabilities are getters is read once and kept as checked`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `return {routes, documents: 'unsupported', push: false, capabilityGetters: true};`);
      const popups: string[] = [];
      page.context().on('page', popup => popups.push(popup.url()));
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      assert.deepEqual(await page.evaluate(() => ({...testTransport.reads})), {capabilities: 1, documents: 1, push: 1});
      // The adapter now answers same-origin and push: the page keeps what it checked.
      assert.equal(await page.evaluate(() => testTransport.transport.capabilities.documents), 'same-origin');
      assert.equal(await page.evaluate(() => documentsSupported()), false);
      assert.equal(await page.evaluate(() => pushSupported()), false);
      await page.evaluate(() => openMeshDocumentTab('/view/v2.f.capability/tmp/notes.md'));
      await page.waitForFunction(text => document.querySelector('#flash')?.textContent === text, en['transport.documentsUnsupported']);
      await page.evaluate(() => openWeb('/tmp/notes.md'));
      await page.locator('.transport-unsupported').first().waitFor();
      await page.waitForTimeout(500);
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('iframe, img')]
        .map(node => node.getAttribute('src')).filter(src => src && !src.startsWith('data:'))), []);
      assert.equal(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(list => list.length)), 0);
      assert.deepEqual(popups, [], 'no new tab');
      assertNoBypass(from);
      assert.deepEqual(errors, []);
      await page.context().close();
    });

    test(`${layout.name}: scoped listing omissions remove the row without reporting a session end`, {timeout: 30_000}, async () => {
      const from = reached.length;
      const {page, errors} = await open(layout, `let listings = 0;
routes['/api/sessions'] = () => {
  listings++;
  const rows = listings === 1 ? listing().mesh : [];
  return json({...listing(), mesh: rows, transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'project-a'}}});
};
return {routes};`);
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      assert.equal(await page.evaluate(() => find('alpha')?.name), 'alpha');
      await page.evaluate(() => openSession('alpha'));
      await page.evaluate(() => started.then(control => control.refresh()));
      await page.waitForFunction(() => !find('alpha'));
      assert.deepEqual(await page.evaluate(() => data.session_listing_reconciliation), {
        visible: [], ended: [], leftScope: [{name: 'alpha', created: 1234}], revoked: [],
      });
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

  test('a pin is shown as guessed when its live session has a guessed id, a pin read from storage included', {timeout: 30_000}, async () => {
    const from = reached.length;
    const {page, errors} = await open(LAYOUTS[0], `
routes['/api/sessions'] = () => json({...listing(), mesh: [
  {id: 'guess', name: 'guess', kind: 'mesh', created: 1300, cwd: '/tmp/g', pid: 8, label: 'guess',
    agent: {type: 'claude', session_id: 'guessconv-0001', status: 'idle', identity_source: 'history_cwd'}},
  {id: 'sure', name: 'sure', kind: 'mesh', created: 1400, cwd: '/tmp/s', pid: 9, label: 'sure',
    agent: {type: 'claude', session_id: 'sureconv-0001', status: 'idle'}},
]});
localStorage.setItem('adapter.pinnedSessions', JSON.stringify([{agent: 'claude', id: 'guessconv-0001', guessed: true},
  {agent: 'claude', id: 'sureconv-0001'}]));
return {routes};`);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    await page.waitForFunction(() => find('guess') && find('sure'));
    // The stored mark is dropped at the first read; the listing still says the id is guessed.
    assert.equal(await page.evaluate(() => localStorage.getItem('adapter.pinnedSessions')),
      JSON.stringify([{agent: 'claude', id: 'guessconv-0001'}, {agent: 'claude', id: 'sureconv-0001'}]));
    const warning = en['history.card.pinGuessed'];
    const cards = await page.evaluate(() => ['guessconv-0001', 'sureconv-0001'].map(id => {
      const d = {agent: 'claude', id, cwd: '/tmp', updated: 1, started: 1, tin: 0, tcr: 0, tcw: 0, tout: 0, n_user: 0, n_assistant: 0};
      return histCardHtml(d, liveOf(id, 'claude'));
    }));
    assert.ok(cards[0].includes(warning), 'the History card of the guessed pin warns');
    assert.ok(!cards[1].includes(warning), 'a pin whose id the agent reported does not');
    assertNoBypass(from);
    assert.deepEqual(errors, []);
    await page.context().close();
  });

  test('onUnavailable after start shows the banner, disposes the adapter and stops polling', {timeout: 30_000}, async () => {
    const from = reached.length;
    const {page, errors} = await open(LAYOUTS[0], `return {routes};`);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    assert.equal(await page.locator('#transport-status').getAttribute('data-state'), 'connected');
    await page.evaluate(() => testTransport.becomeUnavailable('gone'));
    await page.locator('#transport-unavailable').waitFor();
    assert.equal(await page.locator('#transport-status').isVisible(), false);
    assert.equal(await page.locator('#transport-unavailable').textContent(), en['transport.unavailable']);
    assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
    const events = await page.evaluate(() => testTransport.events);
    assert.deepEqual(events.slice(-3), ['unavailable', 'unsubscribe', 'dispose']);
    const count = (await requests(page)).length;
    await page.waitForTimeout(4_500);   // past the 4000 ms listing cadence
    assert.equal((await requests(page)).length, count, 'no request after the transport became unavailable');
    assert.ok(!(await page.evaluate(() => testTransport.events)).some(event => event.startsWith('refused')),
      'the page does not even try the adapter again');
    assertNoBypass(from);
    assert.deepEqual(errors, []);
    await page.context().close();
  });

  test('dispose() is still called when an earlier step of the disposal throws', {timeout: 30_000}, async () => {
    const from = reached.length;
    const {page} = await open(LAYOUTS[0], `return {routes};`);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    await page.evaluate('retirePageInput = () => { throw new Error("step failed"); }');
    assert.equal(await page.evaluate(() => started.then(control => control.dispose()).then(() => 'disposed', error => error.message)),
      'step failed');
    assert.equal(await page.locator('#transport-status').isVisible(), false);
    assert.deepEqual((await page.evaluate(() => testTransport.events)).slice(-2), ['unsubscribe', 'dispose']);
    assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
    assertNoBypass(from);
    await page.context().close();
  });

  test('onUnavailable returning something other than a function: dispose() is still called', {timeout: 30_000}, async () => {
    const from = reached.length;
    const {page, errors} = await open(LAYOUTS[0], `return {routes, subscriptionHandle: {unsubscribe: 'not a function'}};`);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    await page.evaluate(() => started.then(control => control.dispose()));
    assert.equal((await page.evaluate(() => testTransport.events)).at(-1), 'dispose');
    assert.ok(!(await page.evaluate(() => testTransport.events)).includes('unsubscribe'));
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
