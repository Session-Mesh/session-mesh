// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Document modes of the transport contract (static/transport-contract.ts, DocumentMode), on a desktop
// (1000×700) and a phone (390×800, touch) layout.
//   - "unsupported" (the in-memory adapter of tests/helpers/test-transport.ts): each entry point to a
//     document shows the message transport.documentsUnsupported and loads nothing from the page's origin.
//     The entry points: a file opened in a pane, a terminal path clicked plainly and with Ctrl or Cmd, the
//     pane menu's "Reload" and "Open in an external tab", the whiteboard (the session pane's button), the
//     session's demo (its pane menu) and the Projects view's document panel. The fixture's request log shows no
//     /view, /static/board.html or /demo-scene request, the page sets no frame or image source, and no tab
//     opens. A watched document is not polled, and loadFrame refuses when called directly. As a control of
//     the request log, the same adapter under "same-origin" loads each of these frames from the origin.
//   - "same-origin" (the local adapter, the server of tests/terminal-browser-lib.ts): a Markdown file with a
//     relative image and a relative link loads in its pane as before; the image is shown, and the link opens
//     the next file in the same frame.
// Needs MESH_CHROMIUM (skipped without it; MESH_REQUIRE_BROWSER=1 makes the absence a failure); the
// same-origin part also needs MESH_PTYHOST_CMD and MESH_MESH_HISTORY_CMD.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {build} from 'esbuild';
import {chromium, type Browser, type Page} from 'playwright-core';
import {BROWSER_LOCALE, chromiumLaunchOptions} from './helpers/browser-launch.ts';
import type {createTestTransport} from './helpers/test-transport.ts';
import {freshDir, png, signedContext, writeDoc} from './browser-fixtures/batch2-support.ts';
import {TerminalMesh} from './terminal-browser-lib.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const STATIC = path.join(ROOT, 'static');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const en = JSON.parse(fs.readFileSync(path.join(STATIC, 'i18n/en.json'), 'utf8')) as Record<string, string>;
const fr = JSON.parse(fs.readFileSync(path.join(STATIC, 'i18n/fr.json'), 'utf8')) as Record<string, string>;
const MESSAGE = en['transport.documentsUnsupported']!;

const LAYOUTS = [
  {name: 'desktop', options: {viewport: {width: 1000, height: 700}}},
  {name: 'phone', options: {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true}},
] as const;

// A load of a document from the page's origin: what "unsupported" forbids.
const DOCUMENT_LOAD = /^\/(?:view\/|static\/board\.html|demo-scene\/)/;

test('the message exists in English and French', () => {
  assert.ok(MESSAGE.length > 0);
  assert.ok((fr['transport.documentsUnsupported'] ?? '').length > 0);
  assert.notEqual(fr['transport.documentsUnsupported'], MESSAGE);
});

test('the request-log pattern names the document loads, and nothing the page needs', () => {
  for (const url of ['/view/v2.f.capability/tmp/notes.md', '/static/board.html?v=1&session=alpha', '/demo-scene/alpha/3?created=1']) {
    assert.ok(DOCUMENT_LOAD.test(url), url);
  }
  for (const url of ['/', '/static/app.js', '/static/i18n/en.json', '/api/view', '/api/demo-scene/alpha/catalog', '/viewlib/x.js']) {
    assert.ok(!DOCUMENT_LOAD.test(url), url);
  }
});

// The page's own entry, in place of static/local-entry.js.
const ENTRY = `
const options = globalThis.transportTestOptions();
globalThis.testTransport = MeshTestTransport.createTestTransport(options);
globalThis.started = MeshUI.start({transport: testTransport.transport, storagePrefix: 'adapter'});
globalThis.startOutcome = started.then(() => 'started', error => error?.name ?? String(error));
`;

// One session, a document description for any path, and a legacy demo whose scene the adapter describes.
const ROUTES = `
const json = (value, init = {}) => new Response(JSON.stringify(value), {...init, headers: {'Content-Type': 'application/json', ...(init.headers ?? {})}});
const listing = () => ({mesh: [{id: 'alpha', name: 'alpha', kind: 'mesh', created: 1234, pty_capabilities: ['acknowledged_input_v1'],
  cwd: '/tmp/alpha', pid: 7}], external: [], home: '/tmp', now: Date.now() / 1000, management: {state: 'observed', sessions: []}});
const describeDoc = request => {
  const target = JSON.parse(new TextDecoder().decode(new Uint8Array(request.body))).target;
  const ext = target.slice(target.lastIndexOf('.'));
  return json({url: '/view/v2.f.capability' + target, target, type: 'file', kind: 'markdown', ext, sandbox: 'allow-scripts', inert: false});
};
return {documents: MODE, routes: {
  '/api/sessions': () => json(listing()),
  '/api/dirs': () => json([]),
  '/api/history': () => json({sessions: [], full: true, gen: 't'}),
  '/api/view': describeDoc,
  // Every watched file has always just changed: a poll would reload its pane.
  '/api/stat': request => json({mtimes: Object.fromEntries(JSON.parse(new TextDecoder().decode(new Uint8Array(request.body))).targets
    .map(target => [target, Date.now()]))}),
  '/api/demo-scene/alpha/catalog': () => json([]),
  '/api/demo-scene/alpha': () => json({format: 'mesh-scene-v1', version: 3}, {headers: {'X-Mesh-Frame-Sandbox': 'allow-scripts'}}),
}};
`;

declare const testTransport: ReturnType<typeof createTestTransport>;
declare const startOutcome: Promise<string>;
declare const panes: {id: string; el: HTMLElement}[];
declare const active: {id: string; el: HTMLElement} | null;
declare const workController: unknown;
declare function openWeb(target: string): Promise<void>;
declare function openSession(id: string): void;
declare function setProjects(on: boolean): void;
declare function followLink(kind: string, text: string, event: {ctrlKey?: boolean; metaKey?: boolean}, pane: unknown): void;
declare const started: Promise<{refresh(): Promise<void>}>;
declare const webs: Map<string, {watch?: boolean}>;
declare function loadFrame(frame: Element | null, src: string): void;
declare function openBoard(id: string): void;
declare function openDemoScene(id: string, focus: boolean): Promise<void>;

describe('document mode "unsupported"', {skip}, () => {
  let server: http.Server;
  let origin = '';
  let browser: Browser;
  let transportScript = '';
  const reached: string[] = [];

  before(async () => {
    const bundle = await build({entryPoints: [path.join(ROOT, 'tests/helpers/test-transport.ts')], bundle: true,
      format: 'iife', target: 'es2022', write: false});
    transportScript = bundle.outputFiles[0]!.text;
    server = http.createServer((request, response) => {
      const url = request.url ?? '/';
      const pathname = new URL(url, 'http://fixture').pathname;
      reached.push(url);
      if (pathname === '/test/transport.js' || pathname === '/test/entry.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(pathname === '/test/entry.js' ? ENTRY : transportScript);
        return;
      }
      // Anything else under /static/ is the application, except board.html: a document, served here so that a
      // load of it would succeed and be seen.
      const file = pathname === '/' ? path.join(STATIC, 'index.html')
        : pathname.startsWith('/static/') ? path.resolve(STATIC, decodeURIComponent(pathname.slice('/static/'.length))) : null;
      if (!file || !file.startsWith(STATIC + path.sep) && file !== path.join(STATIC, 'index.html') || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        response.writeHead(DOCUMENT_LOAD.test(pathname) ? 200 : 404, {'Content-Type': 'text/html'});
        response.end(DOCUMENT_LOAD.test(pathname) ? '<p>document</p>' : '');
        return;
      }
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
    server.on('upgrade', (_request, socket) => socket.destroy());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--mute-audio', '--disable-gpu']));
  });
  after(async () => {
    await browser?.close();
    server?.close();
  });

  async function openPage(layout: typeof LAYOUTS[number], mode: 'unsupported' | 'same-origin') {
    const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
    const page = await context.newPage();
    const errors: string[] = [];
    const popups: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    context.on('page', popup => popups.push(popup.url()));
    await page.addInitScript(`globalThis.transportTestOptions = () => { const MODE = ${JSON.stringify(mode)};\n${ROUTES} };`);
    await page.goto(origin);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    return {context, page, errors, popups};
  }
  // Waits until a request whose path matches `pattern` reached the fixture since `from`.
  const reachedMatching = async (pattern: RegExp, from: number) => {
    const deadline = Date.now() + 10_000;
    while (!reached.slice(from).some(url => pattern.test(url))) {
      assert.ok(Date.now() < deadline, `${pattern} was never loaded`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };

  for (const layout of LAYOUTS) {
    // The control of the request log: under "same-origin", the same adapter's document, whiteboard and demo do
    // load their frames from the page's origin, and the fixture sees each of them.
    test(`${layout.name}: under "same-origin" the same entry points load their frames from the page's origin`, {timeout: 60_000}, async () => {
      const from = reached.length;
      const {context, page} = await openPage(layout, 'same-origin');
      await page.evaluate(() => openWeb('/tmp/notes.md'));
      await reachedMatching(/^\/view\/v2\.f\.capability\/tmp\/notes\.md\?dt=/, from);
      await page.evaluate(() => openBoard('alpha'));
      await reachedMatching(/^\/static\/board\.html\?/, from);
      await page.evaluate(() => openDemoScene('alpha', true));
      await reachedMatching(/^\/demo-scene\/alpha\/3\?created=1234/, from);
      assert.equal(await page.locator('.transport-unsupported').count(), 0);
      await context.close();
    });

    test(`${layout.name}: every document entry point shows the message and loads nothing from the page's origin`, {timeout: 90_000}, async () => {
      const from = reached.length;
      const {context, page, errors, popups} = await openPage(layout, 'unsupported');

      const flash = page.locator('#flash');
      const clearFlash = () => page.evaluate(() => { const node = document.querySelector('#flash')!; node.textContent = ''; node.hidden = true; });
      const expectFlash = async () => {
        await page.waitForFunction(text => document.querySelector('#flash')?.textContent === text, MESSAGE);
        assert.equal(await flash.isVisible(), true);
        await clearFlash();
      };
      const views = async () => (await page.evaluate(() => testTransport.requests.filter(request => request.path === '/api/view').length));
      const markPanes = () => page.evaluate(() => { for (const p of panes) p.el.dataset.testId = p.id; });
      const expectNotice = async (id: string) => {
        await page.waitForFunction(id => panes.some(p => p.id === id && p.el.querySelector('.transport-unsupported')), id);
        await markPanes();
        const notice = page.locator(`section.pane[data-test-id="${id}"] .transport-unsupported`);
        await notice.waitFor();
        assert.equal(await notice.textContent(), MESSAGE);
        assert.equal(await notice.getAttribute('role'), 'status');
      };
      // Opens the visible pane's menu and picks the item labelled `label`.
      const menu = async (id: string, label: string) => {
        await markPanes();
        const section = page.locator(`section.pane[data-test-id="${id}"]`);
        await section.locator('[data-act="more"]').click();
        await page.getByRole('menuitem', {name: label}).click();
      };

      // A file opened in a pane: described through the adapter, then the message in place of the frame.
      await page.evaluate(() => openWeb('/tmp/notes.md'));
      await expectNotice('web:/tmp/notes.md');
      assert.equal(await views(), 1, 'the description goes through the adapter');

      // The pane menu: "Reload" and "Open in an external tab" are refused with the message, before any request.
      await menu('web:/tmp/notes.md', en['paneActions.action.reload']!);
      await expectFlash();
      await menu('web:/tmp/notes.md', en['paneActions.action.newtab']!);
      await expectFlash();
      assert.equal(await views(), 1, 'reload and new tab describe nothing');

      // A terminal path: a plain click opens the pane with the message; Ctrl or Cmd is refused before any request.
      await page.evaluate(() => followLink('file', '/tmp/other.md', {}, panes[0]));
      await expectNotice('web:/tmp/other.md');
      assert.equal(await views(), 2);
      for (const modifier of [{ctrlKey: true}, {metaKey: true}]) {
        await page.evaluate(modifier => followLink('file', '/tmp/third.md', modifier, panes[0]), modifier);
        await expectFlash();
      }
      assert.equal(await views(), 2, 'Ctrl/Cmd-click describes nothing');

      // A watched document is not polled: its reload would be refused. The listing refresh is what polls.
      assert.equal(await page.evaluate(() => panes.filter(p => webs.get(p.id)).map(p => (webs.get(p.id)!.watch = true)).length), 1);
      await page.evaluate(() => started.then(ui => ui.refresh()));
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => testTransport.requests.filter(request => request.path === '/api/stat').length), 0,
        'no watch poll');
      assert.equal(await page.evaluate(() => document.querySelector('#flash')?.textContent ?? ''), '');

      // loadFrame itself refuses, for any caller that would reach it without the guards above.
      assert.equal(await page.evaluate(() => {
        try { loadFrame(document.querySelector('iframe.web'), '/view/v2.f.capability/tmp/notes.md'); return 'loaded'; }
        catch (error) { return (error as Error).message; }
      }), MESSAGE);

      // The whiteboard, from the session pane's own button.
      await page.evaluate(() => openSession('alpha'));
      await markPanes();
      await page.locator('section.pane[data-test-id="alpha"] [data-act="board"]').click();
      await expectNotice('board:alpha');
      // Its menu's new tab is refused as well.
      await menu('board:alpha', en['paneActions.action.newtab']!);
      await expectFlash();

      // The session's demo, from its pane menu: the scene is described through the adapter, then the message.
      await page.evaluate(() => openSession('alpha'));
      await page.waitForFunction(() => active?.id === 'alpha');
      await menu('alpha', en['paneActions.action.demo']!);
      await expectNotice('demo:alpha');
      assert.ok((await page.evaluate(() => testTransport.requests.map(request => request.path))).some(p => p.startsWith('/api/demo-scene/alpha?created=1234')));

      // The Projects view's document panel: the message, no description, no frame, image or new-tab link.
      await page.evaluate(() => setProjects(true));
      await page.waitForFunction(() => workController);
      await page.evaluate(() => {
        const link = document.createElement('a');
        link.href = '#';
        link.dataset.docPath = '/tmp/notes.md';
        link.className = 'test-doc-link';
        link.textContent = 'notes';
        document.querySelector('#work-root')!.append(link);
      });
      await page.locator('a.test-doc-link').click();
      const panel = page.locator('.work-doc-panel');
      await panel.locator('.transport-unsupported').waitFor();
      assert.equal(await panel.locator('.transport-unsupported').textContent(), MESSAGE);
      assert.equal(await panel.locator('iframe, img').count(), 0);
      assert.equal(await panel.locator('.work-doc-newtab').getAttribute('href'), null);
      assert.equal(await views(), 2, 'the panel describes nothing');

      await page.waitForTimeout(500);
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('iframe, img')]
        .map(node => node.getAttribute('src')).filter(src => src && !src.startsWith('data:'))), [], 'no frame or image source');
      assert.deepEqual(reached.slice(from).filter(url => DOCUMENT_LOAD.test(url)), [], 'no document from the page origin');
      assert.deepEqual(popups, [], 'no new tab');
      assert.deepEqual(errors, []);
      await context.close();
    });
  }
});

describe('document mode "same-origin"', {skip}, () => {
  const mesh = new TerminalMesh();
  let browser: Browser;
  before(async () => {
    await mesh.start();
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--mute-audio', '--disable-gpu']));
  });
  after(async () => { await browser?.close(); await mesh.stop(); });

  for (const layout of LAYOUTS) {
    test(`${layout.name}: a Markdown file with a relative image and link loads in its pane`, {timeout: 60_000}, async () => {
      const home = freshDir(mesh);
      writeDoc(home, 'doc/img/pic.png', png());
      writeDoc(home, 'doc/next.md', '# Next page\n');
      const notes = writeDoc(home, 'doc/notes.md', '# Notes\n\n![pic](img/pic.png)\n\n[the next page](next.md)\n');
      const context = await signedContext(browser, mesh, {...layout.options});
      const page: Page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      await page.goto(`${mesh.base}/`);
      await page.waitForFunction(() => typeof openWeb === 'function' && panes.length > 0);
      await page.evaluate(target => openWeb(target), notes);
      await page.locator('iframe.web:not([hidden])').waitFor();
      assert.equal(await page.locator('.transport-unsupported').count(), 0);

      const frame = async (file: string) => {
        const deadline = Date.now() + 15_000;
        for (;;) {
          const found = page.frames().find(f => f.url().includes('/view/') && new URL(f.url()).pathname.endsWith(file));
          if (found) return found;
          assert.ok(Date.now() < deadline, `${file} never loaded in a frame`);
          await page.waitForTimeout(100);
        }
      };
      const notesFrame = await frame('/notes.md');
      await notesFrame.waitForFunction(() => [...window.document.images].length > 0 && [...window.document.images].every(image => image.complete));
      assert.ok(await notesFrame.$eval('img', image => (image as HTMLImageElement).naturalWidth) > 0, 'the relative image loads');
      await notesFrame.getByRole('link', {name: 'the next page'}).click();
      const next = await frame('/next.md');
      await next.getByRole('heading', {name: 'Next page'}).waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    });
  }
});
