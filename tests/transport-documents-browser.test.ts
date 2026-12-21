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
//   - "request" (the in-memory adapter, its files in memory; the page served under the server's own policy,
//     which a srcdoc frame inherits): a Markdown file with a relative image and link, a malicious HTML file, a
//     code file and a static demo scene are read through the adapter and shown in a srcdoc frame whose
//     sandbox attribute is empty, with no src, the frame's own policy first and no capability URL; the image
//     and the link are not followed and the frame says so; the malicious document's script, handlers, links,
//     form, shadow root, frames and refresh are gone and nothing reaches the page; the frame cannot read the
//     page. Reload reads again through the adapter; a new tab and Ctrl/Cmd-click are refused. An image, a
//     document over 4 MiB (streamed without a length), the whiteboard and an interactive demo show a
//     message. The fixture sees no /view, board or demo load, and nothing but the application's own code.
//     Mutation XSS (form/math nesting around xmp, noembed and noframes, and other parser differentials):
//     through the pane and written without the sanitizer (frameDocument alone, then parsed again as a
//     srcdoc, plus 3000 random nestings), no element has a URL attribute, a link or a loading style, and a
//     plain, Ctrl, Shift or middle click on a link's text opens no tab, navigates nothing and requests nothing.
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

test('paired file references use the shared reader and never fetch documents from the app origin', {skip}, async () => {
  const bundle = await build({stdin: {contents: `
    export {createDocumentReader} from './static/runner-document-v3.ts';
    export {readDocument} from './static/transport-documents.ts';
  `, resolveDir: ROOT}, bundle: true, write: false, format: 'iife', globalName: 'PairedDocuments'});
  const browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
  try {
    for (const {options} of LAYOUTS) {
      const page = await browser.newPage(options);
      const requests: string[] = [];
      page.on('request', request => requests.push(request.resourceType()));
      await page.setContent('<iframe sandbox=""></iframe>');
      for (const name of ['marked.min.js', 'purify.min.js'])
        await page.addScriptTag({path: path.join(STATIC, 'vendor', name)});
      await page.addScriptTag({content: bundle.outputFiles[0]!.text});
      for (const [ext, text, selector] of [['.md', '# Sample', 'h1'], ['.html', '<h1>Sample</h1>', 'h1'],
        ['.diff', '+Sample', 'pre.diff']] as const) {
        const reads = await page.evaluate(async ({ext, text}) => {
          const api = (window as unknown as {PairedDocuments: typeof import('../static/runner-document-v3.ts')
            & typeof import('../static/transport-documents.ts')}).PairedDocuments;
          const ref = 'a'.repeat(32);
          const sent: string[] = [];
          const reader = api.createDocumentReader({send(frame) {
            const row = JSON.parse(frame);
            sent.push(row.t);
            if (row.t === 'document_read' && row.ref === ref)
              queueMicrotask(() => reader.receive({v: 3, t: 'document_part', seq: row.seq,
                offset: 0, total: text.length, data: btoa(text)}));
          }}, {name: 'sample', created: 1}, new AbortController().signal);
          const result = await api.readDocument(reader.request, {kind: 'file', url: '/view/runner-document/' + ref,
            ext, inert: false, source: false}, {omitted: 'omitted'});
          reader.close();
          if (!result.ok) throw new Error(result.refusal);
          const frame = document.querySelector('iframe')!;
          await new Promise<void>(resolve => { frame.onload = () => resolve(); frame.srcdoc = result.srcdoc; });
          return sent;
        }, {ext, text});
        assert.deepEqual(reads, ['document_read']);
        assert.match(await page.frameLocator('iframe').locator(selector).textContent({timeout: 3000}) ?? '', /Sample/);
      }
      assert.deepEqual(requests, []);
      await page.close();
    }
  } finally { await browser.close(); }
});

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
let sessionsRequests = 0;
const listing = () => ({mesh: [{id: 'alpha', name: 'alpha', kind: 'mesh', created: 1234, pty_capabilities: ['acknowledged_input_v1'],
  cwd: '/tmp/alpha', pid: 7}], external: [], home: '/tmp', now: Date.now() / 1000, management: {state: 'observed', sessions: []}});
const describeDoc = request => {
  const target = JSON.parse(new TextDecoder().decode(new Uint8Array(request.body))).target;
  const ext = target.slice(target.lastIndexOf('.'));
  return json({url: '/view/v2.f.capability' + target, target, type: 'file', kind: 'markdown', ext, sandbox: 'allow-scripts', inert: false});
};
return {documents: MODE, routes: {
  '/api/sessions': async () => {
    sessionsRequests++;
    if (globalThis.delayFirstListing && sessionsRequests === 1) return json({}, {status: 503});
    if (globalThis.delayFirstListing && sessionsRequests === 2) await new Promise(resolve => setTimeout(resolve, 300));
    return json(listing());
  },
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
declare function find(id: string): {kind: string} | undefined;
declare const panes: {id: string; el: HTMLElement}[];
declare const active: {id: string; el: HTMLElement} | null;
declare const workController: unknown;
declare function addPane(): unknown;
declare function setActive(pane: typeof active): void;
declare function openWeb(target: string, base?: string, options?: {anchor: typeof active}): Promise<void>;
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

  async function openPage(layout: typeof LAYOUTS[number], mode: 'unsupported' | 'same-origin', delayFirstListing = false) {
    const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
    const page = await context.newPage();
    const errors: string[] = [];
    const popups: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    context.on('page', popup => popups.push(popup.url()));
    await page.addInitScript(`globalThis.delayFirstListing = ${JSON.stringify(delayFirstListing)};\n` +
      `globalThis.transportTestOptions = () => { const MODE = ${JSON.stringify(mode)};\n${ROUTES} };`);
    await page.goto(origin);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    // The first inventory poll can time out while the fixture server or browser is busy. start() resolves
    // once that first attempt settles, including a failed attempt, so wait for the fixture session itself
    // before exercising actions that require it (such as openBoard).
    await page.waitForFunction(() => find('alpha')?.kind === 'mesh');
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
  // Waits until a frame of the page committed a document whose URL contains `part`.
  const frameShows = async (page: Page, part: string) => {
    const deadline = Date.now() + 10_000;
    while (!page.frames().some(frame => frame.url().includes(part))) {
      assert.ok(Date.now() < deadline, `no frame ever showed ${part}`);
      await page.waitForTimeout(50);
    }
  };

  for (const layout of LAYOUTS) {
    // The control of the request log: under "same-origin", the same adapter's document, whiteboard and demo do
    // load their frames from the page's origin, and the fixture sees each of them.
    test(`${layout.name}: under "same-origin" the same entry points load their frames from the page's origin`, {timeout: 60_000}, async () => {
      const from = reached.length;
      const {context, page} = await openPage(layout, 'same-origin', layout.name === 'phone');
      await page.evaluate(() => openWeb('/tmp/notes.md'));
      await reachedMatching(/^\/view\/v2\.f\.capability\/tmp\/notes\.md\?dt=/, from);
      // The request reaching the fixture does not mean the frame committed it: changing the same frame's src
      // before the sandboxed document committed (it loads in a process of its own) can drop the new navigation.
      await frameShows(page, '/tmp/notes.md?dt=');
      await page.evaluate(() => openBoard('alpha'));
      await reachedMatching(/^\/static\/board\.html\?/, from);
      await frameShows(page, '/static/board.html?');
      await page.evaluate(() => openDemoScene('alpha', true));
      await reachedMatching(/^\/demo-scene\/alpha\/3\?created=1234/, from);
      await frameShows(page, '/demo-scene/alpha/3?created=1234');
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

// The page's policy as the server sends it (ocaml/web/static_policy.ml, index_csp): a srcdoc frame inherits it, so
// the "request" fixture serves the page under it, as production does.
const INDEX_CSP = (() => {
  const source = fs.readFileSync(path.join(ROOT, 'ocaml/web/static_policy.ml'), 'utf8');
  const literal = /let index_csp =\s*"((?:[^"\\]|\\[^])*)"/.exec(source)?.[1];
  assert.ok(literal, 'index_csp found in ocaml/web/static_policy.ml');
  return literal.replace(/\\\n\s*/g, '');
})();
const IN_PANE = en['transport.documentsInPane']!;
const OMITTED = en['transport.documentOmitted']!;
const NEEDS_SCRIPTS = en['transport.documentNeedsScripts']!;
const NOT_VIEWABLE = en['transport.documentNotViewable']!;
const TOO_LARGE = en['transport.documentTooLarge']!.replace('{max}', '4 MiB');

test('the "request" mode\'s messages exist in English and French', () => {
  for (const key of ['transport.documentsInPane', 'transport.documentTooLarge', 'transport.documentNotViewable',
    'transport.documentNeedsScripts', 'transport.documentFailed', 'transport.documentOmitted']) {
    assert.ok((en[key] ?? '').length > 0, key);
    assert.ok((fr[key] ?? '').length > 0, key);
    assert.notEqual(fr[key], en[key], key);
  }
  assert.match(INDEX_CSP, /^default-src 'self'; script-src 'self';.*img-src 'self' blob:;.*frame-src 'self';/);
});

// Mutation XSS: markup that a parse, a serialization and a second parse (a srcdoc) read differently. Before the
// frame's document was written from an allowlist, these left a live link once the frame parsed the document
// again, unless the sanitizer had run first. Their URLs are paths of the page's origin, which the fixture logs.
const MXSS = (['xmp', 'noembed', 'noframes'] as const).map(tag => `<form><math><mtext></form><form><mglyph><${tag}></math>`
  + `<a href="/mx/${tag}" target="_blank" style="display:block;width:300px;height:40px">click ${tag}</a><img src="/mx/${tag}.png">`
  + `<meta http-equiv="refresh" content="0;url=/mx/${tag}-refresh"></${tag}>`);
// Other parser differentials: raw text in foreign content, comments in a style, noscript, attributes.
const DIFFERENTIALS = [
  '<form><math><mtext></form><form><mglyph><style></math><img src="/mx/style" onerror="top.pwn=1">',
  '<svg></p><style><a id="</style><img src=/mx/svgp onerror=top.pwn=1>">',
  '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;img src=/mx/comment&gt;">',
  '<svg><style>&lt;/style&gt;&lt;meta http-equiv="refresh" content="0;url=/mx/svgstyle"&gt;&lt;a href=/mx/svgstyle-link&gt;l&lt;/a&gt;</style></svg>',
  '<noscript><p title="</noscript><img src=/mx/noscript>"></p></noscript><noembed><img title="</noembed><img src=/mx/noembed>"></noembed>',
  '<a h&#x72;ef="/mx/entity">e</a><a href="jav&#x09;ascript:top.pwn=1">j</a><area href="/mx/area"><button formaction="/mx/fa">b</button>',
  '<svg><a xlink:href="/mx/xlink"><text>x</text></a><animate attributeName="href" values="/mx/anim"/><use href="/mx/use"/></svg>',
  '<template shadowrootmode="open"><a href="/mx/shadow">s</a></template><base href="/mx/"><img srcset="/mx/srcset 1x">',
  '<div style="background:url(/mx/bg)">u</div><p style="background:u\\72l(/mx/esc)">v</p><style>@import "/mx/import"; h1{color:red}</style>',
  '<textarea></textarea><a href="/mx/rcdata">r</a><title><a href="/mx/title">t</a></title><plaintext><a href="/mx/plain">p',
];

// The adapter of the "request" mode serves the /view URLs /api/view returns from these files, in memory: the
// fixture's origin serves none of them.
const REQUEST_ROUTES = `
const json = (value, init = {}) => new Response(JSON.stringify(value), {...init, headers: {'Content-Type': 'application/json', ...(init.headers ?? {})}});
const session = (id, created) => ({id, name: id, kind: 'mesh', created, pty_capabilities: ['acknowledged_input_v1'], cwd: '/tmp/' + id, pid: 7});
const listing = () => ({mesh: [session('alpha', 1234), session('beta', 5678)], external: [], home: '/tmp', now: Date.now() / 1000,
  management: {state: 'observed', sessions: []}});
const text = value => new TextEncoder().encode(value);
const FILES = {
  '/tmp/doc/notes.md': text('# Notes\\n\\nSome *text*.\\n\\n![pic](img/pic.png)\\n\\n[the next page](next.md)\\n'),
  '/tmp/doc/evil.html': text('<!doctype html><html><head><meta http-equiv="refresh" content="0;url=/view/refresh">'
    + '<style>body{background:url(evil-bg.png)} h1{color:rgb(1, 2, 3)}</style></head><body><h1>Evil</h1>'
    + '<script>parent.document.title = "pwned"; top.evilRan = 1;</script>'
    + '<img src="x.png" onerror="parent.document.title = \\'pwned-handler\\'">'
    + '<a id="evil-link" href="next.md">the next page</a>'
    + '<form action="/view/steal"><button>send</button></form>'
    + '<div><template shadowrootmode="open"><a href="/view/shadow">shadow</a></template></div>'
    + '<svg><a href="/view/svg"><text y="20">svg link</text></a><image href="/view/svg.png"/>'
    + '<a><set attributeName="href" to="/view/smil"/><text y="40">smil link</text></a></svg>'
    + '<iframe src="/view/inner"></iframe><object data="/view/object"></object>'
    + ${JSON.stringify(MXSS.join(''))} + '</body></html>'),
  '/tmp/doc/mxss.html': text(${JSON.stringify('<h1>Mutations</h1><a href="/mx/blank" target="_blank">open blank</a>' + MXSS.join(''))}),
  '/tmp/doc/code.py': text('print("<b>not markup</b>")\\n'),
  '/tmp/doc/pic.png': new Uint8Array([137, 80, 78, 71]),
};
const describeDoc = request => {
  const target = JSON.parse(new TextDecoder().decode(new Uint8Array(request.body))).target;
  const ext = target.slice(target.lastIndexOf('.'));
  const inert = ext === '.png';
  return json({url: '/view/v2.f.capability' + target, target, kind: 'file', ext, sandbox: inert ? null : 'allow-scripts', inert,
    opens_links: ext === '.md'});
};
const routes = {
  '/api/sessions': () => json(listing()),
  '/api/dirs': () => json([]),
  '/api/history': () => json({sessions: [], full: true, gen: 't'}),
  '/api/view': describeDoc,
  '/api/demo-scene/alpha/catalog': () => json([]),
  '/api/demo-scene/alpha': () => json({format: 'mesh-scene-v0', version: 3}, {headers: {'X-Mesh-Frame-Sandbox': ''}}),
  '/api/demo-scene/beta/catalog': () => json([]),
  '/api/demo-scene/beta': () => json({format: 'mesh-scene-v1', version: 2}, {headers: {'X-Mesh-Frame-Sandbox': 'allow-scripts'}}),
  '/demo-scene/alpha/3': () => new Response('<!doctype html><html><head><style>h1{color:rgb(4, 5, 6)}</style></head>'
    + '<body class="dark"><main><h1>Static demo</h1></main></body></html>', {headers: {'Content-Type': 'text/html'}}),
  // One byte over the bound, streamed without a length: the bound is counted on the stream.
  '/view/v2.f.capability/tmp/doc/big.md': () => {
    let sent = 0;
    const chunk = new Uint8Array(256 * 1024).fill(97);
    return new Response(new ReadableStream({pull(controller) {
      if (sent > 4 * 1024 * 1024) { controller.close(); return; }
      const part = sent + chunk.length > 4 * 1024 * 1024 ? chunk.subarray(0, 4 * 1024 * 1024 + 1 - sent) : chunk;
      sent += part.length;
      controller.enqueue(part);
    }}), {headers: {'Content-Type': 'text/plain'}});
  },
};
for (const [file, bytes] of Object.entries(FILES)) {
  routes['/view/v2.f.capability' + file] = () => new Response(bytes, {headers: {'Content-Type': 'application/octet-stream'}});
}
return {documents: 'request', routes};
`;

describe('document mode "request"', {skip}, () => {
  let server: http.Server;
  let origin = '';
  let browser: Browser;
  let transportScript = '';
  const reached: string[] = [];
  const VIEWLIB = new Set(['marked.min.js', 'purify.min.js']);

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
      // The viewer's parser and sanitizer, as the server's /viewlib/ serves them from static/vendor/.
      const viewlib = pathname.startsWith('/viewlib/') ? pathname.slice('/viewlib/'.length) : null;
      const file = pathname === '/' ? path.join(STATIC, 'index.html')
        : viewlib !== null ? (VIEWLIB.has(viewlib) ? path.join(STATIC, 'vendor', viewlib) : null)
          : pathname.startsWith('/static/') && !DOCUMENT_LOAD.test(pathname)
            ? path.resolve(STATIC, decodeURIComponent(pathname.slice('/static/'.length))) : null;
      // A document load answers 200, so that it would succeed and be seen; the request log is the check.
      if (!file || !file.startsWith(STATIC + path.sep) && file !== path.join(STATIC, 'index.html') || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        response.writeHead(DOCUMENT_LOAD.test(pathname) ? 200 : 404, {'Content-Type': 'text/html'});
        response.end(DOCUMENT_LOAD.test(pathname) ? '<p>document from the origin</p>' : '');
        return;
      }
      let body: string | Buffer = fs.readFileSync(file);
      if (pathname === '/') {
        body = body.toString('utf8').replace(/<!-- mesh:local-entry:start -->[^]*<!-- mesh:local-entry:end -->/,
          '<script src="/test/transport.js"></script><script src="/test/entry.js"></script>');
        response.setHeader('Content-Security-Policy', INDEX_CSP);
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

  for (const anchored of [false, true]) {
    test(`opening a different file after widening reveals the reused tab (anchor ${anchored})`, async () => {
      const context = await browser.newContext({...LAYOUTS[1].options, locale: BROWSER_LOCALE});
      try {
        const page = await context.newPage();
        await page.addInitScript(`globalThis.transportTestOptions = () => {\n${REQUEST_ROUTES} };`);
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('alpha'));
        await page.waitForFunction(() => active?.id === 'alpha' && !!(active as any).conn?.terminal);
        await page.evaluate(() => openWeb('/tmp/doc/notes.md'));
        await page.waitForFunction(() => active?.id === 'web:/tmp/doc/notes.md');
        await page.evaluate(() => {
          const terminal = panes.find(p => p.id === 'alpha')!;
          (terminal as any).group.select(terminal);
        });
        await page.setViewportSize({width: 1100, height: 800});
        await page.waitForFunction(() => matchMedia('(min-width: 761px)').matches);
        await page.evaluate(anchored => openWeb('/tmp/doc/evil.html', undefined, anchored ? {anchor: active} : {}), anchored);
        assert.ok(await page.evaluate(() => {
          const doc = panes.find(p => p.id === 'web:/tmp/doc/evil.html');
          return doc && !doc.el.classList.contains('tab-hidden') && doc.el.getClientRects().length > 0;
        }));
      } finally { await context.close(); }
    });
  }

  for (const layout of LAYOUTS) {
    test(`${layout.name}: documents are read through the adapter into a sandboxed srcdoc frame, and nothing loads from the origin`,
      {timeout: 90_000}, async () => {
        const from = reached.length;
        const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
        const page = await context.newPage();
        const errors: string[] = [];
        const popups: string[] = [];
        page.on('pageerror', error => errors.push(String(error)));
        context.on('page', popup => popups.push(popup.url()));
        await page.addInitScript(`globalThis.transportTestOptions = () => {\n${REQUEST_ROUTES} };`);
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        const title = await page.title();

        const markPanes = () => page.evaluate(() => { for (const p of panes) p.el.dataset.testId = p.id; });
        const paneOf = async (id: string) => {
          await page.waitForFunction(id => panes.some(p => p.id === id), id);
          await markPanes();
          return page.locator(`section.pane[data-test-id="${id}"]`);
        };
        const notice = async (id: string, text: string) => {
          const section = await paneOf(id);
          await section.locator('.transport-unsupported').filter({hasText: text}).waitFor();
          assert.equal(await section.locator('.transport-unsupported').getAttribute('role'), 'status');
          assert.ok(!(await section.locator('iframe.web').getAttribute('srcdoc')), 'no document in the frame');
        };
        // The pane's frame, once its srcdoc is set: its attributes and the Playwright frame of its document.
        const shown = async (id: string, heading: string) => {
          const section = await paneOf(id);
          const element = section.locator('iframe.web');
          await page.waitForFunction(id => panes.find(p => p.id === id)?.el.querySelector('iframe.web')?.getAttribute('srcdoc'), id);
          assert.equal(await element.getAttribute('sandbox'), '', 'an empty sandbox: no script, no same origin');
          assert.equal(await element.getAttribute('src'), null, 'no src');
          const srcdoc = (await element.getAttribute('srcdoc'))!;
          assert.ok(srcdoc.startsWith('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" '
            + `content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none';`), 'the frame\'s policy comes first');
          assert.ok(!srcdoc.includes('/view/') && !srcdoc.includes('capability'), 'no capability URL in the frame');
          // A FrameLocator: the pane may move its frame in the page (a layout change), which loads the srcdoc again.
          const content = section.frameLocator('iframe.web');
          await content.getByRole('heading', {name: heading}).waitFor();
          // The frame of its document, read afresh.
          const frame = async () => (await (await element.elementHandle())!.contentFrame())!;
          return {srcdoc, content, frame};
        };
        const flash = async (text: string) => {
          await page.waitForFunction(text => document.querySelector('#flash')?.textContent === text, text);
          await page.evaluate(() => { const node = document.querySelector('#flash')!; node.textContent = ''; node.hidden = true; });
        };
        const viewRequests = () => page.evaluate(() => testTransport.requests.filter(r => r.path.startsWith('/view/'))
          .map(r => `${r.method} ${r.path} ${r.destination}`));

        await page.evaluate(() => openSession('alpha'));
        await page.waitForFunction(() => active?.id === 'alpha' && !!(active as any).conn?.terminal);
        const terminal = await page.evaluateHandle(() => (active as any).conn.terminal);
        // Markdown with a relative image and a relative link: rendered, the image and the link not followed, and said so.
        await page.evaluate(() => openWeb('/tmp/doc/notes.md'));
        const notes = await shown('web:/tmp/doc/notes.md', 'Notes');
        assert.ok(await page.evaluate(original =>
          (panes.find(p => p.id === 'alpha') as any)?.conn?.terminal === original, terminal));
        assert.deepEqual(await viewRequests(), ['GET /view/v2.f.capability/tmp/doc/notes.md?raw=1 empty']);
        assert.equal(await notes.content.locator('em').textContent(), 'text');
        assert.equal(await notes.content.getByRole('note').textContent(), OMITTED);
        assert.equal(await notes.content.locator('img').count(), 1);
        assert.equal(await notes.content.locator('img').getAttribute('src'), null, 'the image is not loaded');
        assert.equal(await notes.content.locator('img').getAttribute('alt'), 'pic');
        const link = notes.content.getByText('the next page');
        assert.equal(await link.getAttribute('href'), null, 'the link leads nowhere');
        await link.click();
        await page.waitForTimeout(300);
        // Nothing navigated: the document is still there, and the request log (below) shows no load of next.md.
        await notes.content.getByRole('heading', {name: 'Notes'}).waitFor({timeout: 1000});
        // The frame has an opaque origin: the page is out of its reach.
        assert.equal(await (await notes.frame()).evaluate(() => { try { return parent.document.title; } catch { return 'refused'; } }), 'refused');

        // The pane menu: "Reload" reads the document again through the adapter; a new tab is refused.
        const section = await paneOf('web:/tmp/doc/notes.md');
        await section.locator('[data-act="more"]').click();
        await page.getByRole('menuitem', {name: en['paneActions.action.reload']!}).click();
        await page.waitForFunction(() => testTransport.requests.filter(r => r.path.startsWith('/view/')).length === 2);
        await shown('web:/tmp/doc/notes.md', 'Notes');
        await section.locator('[data-act="more"]').click();
        await page.getByRole('menuitem', {name: en['paneActions.action.newtab']!}).click();
        await flash(IN_PANE);
        await page.evaluate(() => followLink('file', '/tmp/doc/notes.md', {ctrlKey: true}, panes[0]));
        await flash(IN_PANE);

        // Unloaded and shown again at once: the frame shows the document, not the blank page of the unload.
        await page.evaluate(() => { const p = panes.find(p => p.id === 'web:/tmp/doc/notes.md')! as unknown as {id: string; unloadFrame(): void; show(id: string, force: boolean): void}; for (let i = 0; i < 5; i++) { p.unloadFrame(); p.show(p.id, true); } });
        await shown('web:/tmp/doc/notes.md', 'Notes');

        // A malicious HTML document: read with ?static; its script, handlers, links, form, shadow root, frames
        // and refresh are gone, its style stays, and nothing reaches the page.
        await page.evaluate(() => openWeb('/tmp/doc/evil.html'));
        const evil = await shown('web:/tmp/doc/evil.html', 'Evil');
        assert.ok((await viewRequests()).includes('GET /view/v2.f.capability/tmp/doc/evil.html?static=1 empty'));
        for (const marker of ['<script', 'onerror', 'href', 'src=', 'action=', 'shadowrootmode', 'refresh', '<iframe', '<object', '<set'])
          assert.ok(!evil.srcdoc.includes(marker), `${marker} removed`);
        assert.equal(await evil.content.locator('h1').evaluate(node => getComputedStyle(node).color), 'rgb(1, 2, 3)', 'the document\'s style applies');
        assert.equal(await evil.content.getByRole('note').textContent(), OMITTED);
        await evil.content.locator('#evil-link').click();
        await page.waitForTimeout(300);
        await evil.content.getByRole('heading', {name: 'Evil'}).waitFor({timeout: 1000});
        assert.equal(await page.title(), title, 'no script of the document ran');
        assert.equal(await page.evaluate(() => (globalThis as {evilRan?: unknown}).evilRan), undefined);

        // Code is shown as text, never as markup.
        await page.evaluate(() => openWeb('/tmp/doc/code.py'));
        await page.waitForFunction(() => panes.some(p => p.id === 'web:/tmp/doc/code.py' && p.el.querySelector('iframe.web')?.getAttribute('srcdoc')?.includes('&lt;b&gt;')));

        // Refused with a message in place of the frame: an image, an oversize document, the whiteboard and an
        // interactive demo scene.
        await page.evaluate(() => openWeb('/tmp/doc/pic.png'));
        await notice('web:/tmp/doc/pic.png', NOT_VIEWABLE);
        await page.evaluate(() => openWeb('/tmp/doc/big.md'));
        await notice('web:/tmp/doc/big.md', TOO_LARGE);
        await page.evaluate(() => openBoard('alpha'));
        await notice('board:alpha', NEEDS_SCRIPTS);
        await page.evaluate(() => openDemoScene('beta', true));
        await notice('demo:beta', NEEDS_SCRIPTS);
        // A static demo scene is read through the adapter (destination "iframe") and shown.
        await page.evaluate(() => openDemoScene('alpha', true));
        const demo = await shown('demo:alpha', 'Static demo');
        assert.ok((await page.evaluate(() => testTransport.requests.map(r => `${r.path} ${r.destination}`)))
          .includes('/demo-scene/alpha/3?created=1234 iframe'));
        assert.equal(await demo.content.locator('h1').evaluate(node => getComputedStyle(node).color), 'rgb(4, 5, 6)');

        await page.waitForTimeout(300);
        assert.deepEqual(reached.slice(from).filter(url => DOCUMENT_LOAD.test(url)), [], 'no document from the page origin');
        assert.deepEqual(reached.slice(from).filter(url => !/^\/(?:$|favicon\.svg$|static\/|test\/|viewlib\/(?:marked|purify)\.min\.js$)/.test(url)), [],
          'only the application\'s own code from the page origin');
        assert.deepEqual(popups, [], 'no new tab');
        assert.deepEqual(errors, []);
        await context.close();
      });
  }

  test('opening a document from a background terminal leaves the other desktop column active', async () => {
    const context = await browser.newContext({...LAYOUTS[0].options, locale: BROWSER_LOCALE});
    try {
      const page = await context.newPage();
      await page.addInitScript(`globalThis.transportTestOptions = () => {\n${REQUEST_ROUTES} };`);
      await page.goto(origin);
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      await page.evaluate(() => openSession('alpha'));
      await page.waitForFunction(() => active?.id === 'alpha' && !!(active as any).conn?.terminal);
      await page.evaluate(() => { addPane(); addPane(); openSession('beta'); });
      await page.waitForFunction(() => active?.id === 'beta' && !!(active as any).conn?.terminal);
      assert.ok(await page.evaluate(async () => {
        const foreground = active;
        const anchor = panes.find(p => p.id === 'alpha')!;
        await openWeb('/tmp/doc/notes.md', undefined, {anchor});
        const doc = panes.find(p => p.id === 'web:/tmp/doc/notes.md');
        return active === foreground && foreground?.el.contains(document.activeElement) &&
          !!doc && doc.el.getClientRects().length > 0 &&
          (doc as any).group === (anchor as any).group && !!(anchor as any).conn?.terminal;
      }));
    } finally { await context.close(); }
  });

  test('reopening a document in a full workspace keeps the active tab visible and the terminal connected', async () => {
    const context = await browser.newContext({...LAYOUTS[0].options, locale: BROWSER_LOCALE});
    try {
      const page = await context.newPage();
      await page.addInitScript(`globalThis.transportTestOptions = () => {\n${REQUEST_ROUTES} };`);
      await page.goto(origin);
      assert.equal(await page.evaluate(() => startOutcome), 'started');
      await page.evaluate(() => openSession('alpha'));
      await page.waitForFunction(() => active?.id === 'alpha' && !!(active as any).conn?.terminal);
      const result = await page.evaluate(async () => {
        const original = active;
        const terminal = (original as any).conn.terminal;
        addPane();
        addPane();
        setActive(original);
        await openWeb('/tmp/doc/notes.md');
        const documentPane = active;
        setActive(original);
        await openWeb('/tmp/doc/notes.md');
        return {
          focused: active === documentPane && active?.id === 'web:/tmp/doc/notes.md',
          visible: !active?.el.classList.contains('tab-hidden'),
          preserved: (original as any).conn?.terminal === terminal,
        };
      });
      assert.deepEqual(result, {focused: true, visible: true, preserved: true});
    } finally { await context.close(); }
  });

  // The attributes and elements that would make a URL live in the frame, checked on its parsed document.
  const LIVE_URLS = (doc: Document = document): string[] => {
    const names = /^(?:href|xlink:href|src|srcset|action|formaction|poster|background|data|ping|attributionsrc)$/i;
    const found: string[] = [];
    for (const element of doc.querySelectorAll('*')) {
      for (const attribute of element.attributes) if (names.test(attribute.name) || /^on/i.test(attribute.name)) found.push(`${element.localName}@${attribute.name}`);
    }
    for (const element of doc.querySelectorAll('a,area,form,button,math,svg,base,link,iframe,object,embed,template,xmp,noembed,noframes,noscript,textarea,title,script'))
      found.push(element.localName);
    // A style that loads something, which only the frame's policy would stop.
    const loads = /url\s*\(|image-set\s*\(|@import|\\/i;
    for (const element of doc.querySelectorAll('[style]')) if (loads.test(element.getAttribute('style')!)) found.push(`${element.localName}@style`);
    for (const element of doc.querySelectorAll('style')) if (loads.test(element.textContent ?? '')) found.push('style');
    if (doc.querySelectorAll('meta').length !== 2) found.push(`meta x${doc.querySelectorAll('meta').length}`);
    if (doc.querySelectorAll('meta[http-equiv="Content-Security-Policy"]').length !== 1) found.push('policy');
    return found;
  };

  test('mutation XSS: the frame has no live URL, and a Ctrl, Shift or middle click on a link\'s text opens nothing',
    {timeout: 90_000}, async () => {
      const from = reached.length;
      const context = await browser.newContext({...LAYOUTS[0].options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const popups: string[] = [];
      const navigations: string[] = [];
      const errors: string[] = [];
      context.on('page', popup => popups.push(popup.url()));
      page.on('pageerror', error => errors.push(String(error)));
      await page.addInitScript(`globalThis.transportTestOptions = () => {\n${REQUEST_ROUTES} };`);
      await page.goto(origin);
      assert.equal(await page.evaluate(() => startOutcome), 'started');

      // Through the pane: read through the adapter, sanitized, then written from the allowlist.
      await page.evaluate(() => openWeb('/tmp/doc/mxss.html'));
      await page.waitForFunction(() => panes.find(p => p.id === 'web:/tmp/doc/mxss.html')?.el.querySelector('iframe.web')?.getAttribute('srcdoc'));
      const element = await page.evaluateHandle(() => panes.find(p => p.id === 'web:/tmp/doc/mxss.html')!.el.querySelector('iframe.web')!);
      const frame = (await element.asElement()!.contentFrame())!;
      await frame.getByRole('heading', {name: 'Mutations'}).waitFor();
      page.on('framenavigated', navigated => { if (navigated !== page.mainFrame()) navigations.push(navigated.url()); });
      // The control of the navigation log: a frame like the fixtures below, added to the page, logs nothing;
      // a click on a live link in it logs its navigation. Neither loads anything from the page's origin.
      await page.evaluate(() => {
        const control = document.createElement('iframe');
        control.id = 'navigation-control';
        control.setAttribute('sandbox', '');
        control.style.cssText = 'position:fixed;top:0;left:0;width:300px;height:100px;z-index:99999;background:white';
        control.srcdoc = '<a href="about:blank#navigation-control">live link</a>';
        document.body.append(control);
      });
      const control = (await (await page.$('#navigation-control'))!.contentFrame())!;
      await control.waitForLoadState();
      await page.waitForTimeout(300);
      assert.deepEqual(navigations, [], 'a frame the test adds is not a navigation');
      await control.getByText('live link', {exact: true}).click();
      const controlDeadline = Date.now() + 10_000;
      while (!navigations.some(url => url.endsWith('#navigation-control'))) {
        assert.ok(Date.now() < controlDeadline, `the control's navigation was never logged (${navigations})`);
        await page.waitForTimeout(50);
      }
      await page.evaluate(() => document.getElementById('navigation-control')!.remove());
      navigations.length = 0;
      assert.deepEqual(await frame.evaluate(LIVE_URLS), [], 'no live URL in the pane\'s frame');
      // Clicks each text of `texts`, which must be shown, and of `maybe` when shown, with each modifier.
      const clickAll = async (target: typeof frame, texts: string[], maybe: string[] = []) => {
        for (const text of [...texts, ...maybe]) {
          const link = target.getByText(text, {exact: true});
          if (maybe.includes(text) && !(await link.count())) continue;
          assert.ok(await link.count(), `"${text}" is shown`);
          await link.first().click({modifiers: ['Control']});
          await link.first().click({modifiers: ['Shift']});
          await link.first().click({button: 'middle'});
          await link.first().click();
        }
        await page.waitForTimeout(300);
        assert.equal(await target.evaluate(() => location.href), 'about:srcdoc', 'the frame did not navigate');
      };
      // The mutation payloads' own links are gone with the MathML that holds them; "open blank" is a plain link.
      await clickAll(frame, ['open blank'], ['click xmp', 'click noembed', 'click noframes']);
      await frame.getByRole('heading', {name: 'Mutations'}).waitFor({timeout: 1000});

      // Without the sanitizer: the payloads written straight from the allowlist (frameDocument, as the pane
      // does after DOMPurify), parsed again as a srcdoc. A mutation that drops DOMPurify keeps this safe.
      // The check, defined in the page (an expression evaluated by the test, not by the page's scripts).
      await page.evaluate(`globalThis.liveUrls = ${LIVE_URLS.toString()}`);
      const raw = await page.evaluate(([payloads]) => {
        const documents = (globalThis as unknown as {MeshPaneActions: {transportDocuments: {frameDocument(html: string, texts: {omitted: string}, textStyle: boolean, doc: Document): string}}})
          .MeshPaneActions.transportDocuments;
        return payloads.map(payload => documents.frameDocument(payload, {omitted: 'omitted'}, false, document));
      }, [[...MXSS, ...DIFFERENTIALS].map(payload => '<a href="/mx/raw" target="_blank">raw link</a>' + payload)]);
      for (const [index, srcdoc] of raw.entries()) {
        const live = await page.evaluate(srcdoc => (globalThis as unknown as {liveUrls(doc: Document): string[]})
          .liveUrls(new DOMParser().parseFromString(srcdoc, 'text/html')), srcdoc);
        assert.deepEqual(live, [], `payload ${index} written without the sanitizer: ${srcdoc}`);
      }
      // The same documents in a frame like the pane's, clicked with each modifier.
      for (const [index, srcdoc] of raw.slice(0, MXSS.length).entries()) {
        await page.evaluate(([srcdoc, index]) => {
          const frame = document.createElement('iframe');
          frame.id = `raw-${index}`;
          frame.setAttribute('sandbox', '');
          frame.style.cssText = 'position:fixed;top:0;left:0;width:600px;height:400px;z-index:99999;background:white';
          frame.srcdoc = srcdoc;
          document.body.append(frame);
        }, [srcdoc, index] as const);
        const rawFrame = (await (await page.$(`#raw-${index}`))!.contentFrame())!;
        await rawFrame.waitForLoadState();
        assert.deepEqual(await rawFrame.evaluate(LIVE_URLS), [], `payload ${index} in a frame`);
        // The payload's own link text is gone with the MathML that held it; were it kept, it is clicked too.
        await clickAll(rawFrame, ['raw link'], ['click xmp', 'click noembed', 'click noframes']);
        await page.evaluate(index => document.getElementById(`raw-${index}`)!.remove(), index);
      }

      // Random nestings of foreign content, raw-text elements and closing tags around a link, an image, a
      // refresh and a base, written without the sanitizer: no live URL once parsed again.
      const fuzzed = await page.evaluate(count => {
        const documents = (globalThis as unknown as {MeshPaneActions: {transportDocuments: {frameDocument(html: string, texts: {omitted: string}, textStyle: boolean, doc: Document): string}}})
          .MeshPaneActions.transportDocuments;
        const live = (globalThis as unknown as {liveUrls(doc: Document): string[]}).liveUrls;
        const tags = ['svg', 'math', 'title', 'desc', 'style', 'select', 'table', 'form', 'p', 'textarea', 'a', 'noscript', 'xmp',
          'noembed', 'noframes', 'template', 'foreignObject', 'mtext', 'mglyph', 'annotation-xml encoding="text/html"', 'iframe',
          'option', 'plaintext', 'listing', 'pre', 'div', 'td', 'tr', 'caption', 'colgroup', 'frameset', 'object', 'button', 'li', 'img'];
        const breakers = ['</style>', '<!--', '-->', '</title>', '</textarea>', '</svg>', '</math>', '</p>', '</form>', '</table>',
          '</xmp>', '</noscript>', '</select>', '<![CDATA[', ']]>', '"', '>', '</a>', '</noembed>', '</noframes>', '</template>'];
        const inner = ['<a href="/mx/fuzz">L</a>', '<meta http-equiv="refresh" content="0;url=/mx/fuzz-refresh">', '<img src="/mx/fuzz.png">',
          '<div style="background:url(/mx/fuzz-bg)">b</div>', '<a xlink:href="/mx/fuzz-xlink">x</a>', '<base href="/mx/">'];
        let seed = 7;
        const next = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const pick = <T,>(values: readonly T[]) => values[next(values.length)]!;
        const failures: string[] = [];
        for (let i = 0; i < count && failures.length < 5; i++) {
          let html = '';
          const open: string[] = [];
          for (let depth = 1 + next(5); depth > 0; depth--) {
            const tag = pick(tags);
            html += `<${tag}>`;
            open.push(tag.split(' ')[0]!);
            if (next(3) === 0) html += pick(breakers);
          }
          html += pick(inner) + (next(2) ? pick(breakers) + pick(inner) : '');
          while (open.length) { const tag = open.pop(); if (next(2)) html += `</${tag}>`; if (next(4) === 0) html += pick(breakers) + pick(inner); }
          const srcdoc = documents.frameDocument(html, {omitted: 'omitted'}, false, document);
          const found = live(new DOMParser().parseFromString(srcdoc, 'text/html'));
          if (found.length) failures.push(`${found.join(',')} :: ${html}`);
        }
        return failures;
      }, 3000);
      assert.deepEqual(fuzzed, []);

      await page.waitForTimeout(500);
      assert.deepEqual(popups, [], 'no new tab');
      assert.deepEqual(navigations, [], 'no frame navigated');
      assert.deepEqual(reached.slice(from).filter(url => !/^\/(?:$|favicon\.svg$|static\/|test\/|viewlib\/(?:marked|purify)\.min\.js$)/.test(url)), [],
        'nothing but the application\'s code from the page\'s origin');
      assert.deepEqual(await page.evaluate(() => testTransport.requests.filter(r => r.path.startsWith('/view/')).map(r => r.path)),
        ['/view/v2.f.capability/tmp/doc/mxss.html?static=1'], 'one read through the adapter, nothing else');
      assert.equal(await page.evaluate(() => (globalThis as {pwn?: unknown}).pwn), undefined);
      assert.deepEqual(errors, []);
      await context.close();
    });

  // readDocument itself, in the page: a text file's leading newline is kept (the parser drops the one right after
  // <pre>), and a link or resource the sanitizer removed, which the allowlist never sees, is said in the frame.
  test('a text file keeps its leading newline; what the sanitizer removed is said in the frame', {timeout: 60_000}, async () => {
    const context = await browser.newContext({...LAYOUTS[0].options, locale: BROWSER_LOCALE});
    const page = await context.newPage();
    await page.addInitScript(`globalThis.transportTestOptions = () => {\n${REQUEST_ROUTES} };`);
    await page.goto(origin);
    assert.equal(await page.evaluate(() => startOutcome), 'started');
    const shown = await page.evaluate(async () => {
      const documents = (globalThis as unknown as {MeshPaneActions: {transportDocuments: {readDocument(request: (input: string) => Promise<Response>,
        source: unknown, texts: {omitted: string}, doc: Document): Promise<{ok: boolean; srcdoc?: string}>}}}).MeshPaneActions.transportDocuments;
      const read = async (body: string, ext: string, source = false) => {
        const result = await documents.readDocument(async () => new Response(body), {kind: 'file', url: '/view/c/f' + ext, ext, inert: false, source},
          {omitted: 'OMITTED'}, document);
        const doc = new DOMParser().parseFromString(result.srcdoc ?? '', 'text/html');
        return {added: doc.querySelectorAll('pre .added').length, pre: doc.querySelector('pre')?.textContent ?? null, notice: doc.querySelector('[role="note"]')?.textContent ?? null,
          text: doc.body.textContent};
      };
      return {
        patch: await read('+ hello\r\n- old\r\n', '.patch'),
        source: await read('+ hello\r\n- old\r\n', '.diff', true),
        large: await read('+ row\n'.repeat(10001), '.diff'),
        leading: await read('\nhello', '.txt'), twice: await read('\n\nhello', '.txt'), plain: await read('hello', '.txt'),
        stylesheet: await read('<!doctype html><html><head><link rel="stylesheet" href="theme.css"></head><body><p>styled</p></body></html>', '.html'),
        frame: await read('<p>framed</p><iframe src="inner.html"></iframe>', '.html'),
        markdown: await read('# Title\n\n<link rel="stylesheet" href="theme.css">\n\ntext\n', '.md'),
        clean: await read('<p>nothing to drop</p>', '.html'),
        page: await read('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
          + '<title>t</title><base target="_self"></head><body><p>a whole page</p></body></html>', '.html'),
        refresh: await read('<!doctype html><html><head><meta http-equiv="refresh" content="0;url=next.html"></head><body><p>r</p></body></html>', '.html'),
      };
    });
    assert.equal(shown.patch.pre, '+ hello\n- old\n');
    assert.equal(shown.patch.added, 1);
    assert.equal(shown.source.pre, shown.patch.pre);
    assert.equal(shown.source.added, 0);
    assert.equal(shown.large.pre, '+ row\n'.repeat(10001));
    assert.equal(shown.large.added, 0);
    assert.equal(shown.leading.pre, '\nhello');
    assert.equal(shown.twice.pre, '\n\nhello');
    assert.equal(shown.plain.pre, 'hello');
    assert.equal(shown.stylesheet.notice, 'OMITTED', 'a style sheet link the sanitizer removed');
    assert.equal(shown.frame.notice, 'OMITTED', 'a frame the sanitizer removed');
    assert.equal(shown.markdown.notice, 'OMITTED', 'raw HTML in Markdown');
    assert.equal(shown.clean.notice, null, 'nothing dropped, no notice');
    assert.equal(shown.page.notice, null, 'a page\'s charset, viewport, title and base target load nothing');
    assert.equal(shown.refresh.notice, 'OMITTED', 'a refresh navigates');
    assert.match(shown.clean.text, /nothing to drop/);
    await context.close();
  });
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
