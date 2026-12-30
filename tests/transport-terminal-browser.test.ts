// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A terminal through another transport adapter (MeshUI.start, static/transport-contract.ts), here the
// in-memory adapter of tests/helpers/test-transport.ts playing the far end, on a desktop and a phone layout:
// the pane attaches through openTerminal and shows the adapter's output, keys typed in it reach the
// channel, and after the far end closes the channel the pane opens another through the same adapter,
// where typing goes on. No WebSocket opens, in the page or to the page's origin, and nothing of the session
// (its name, output or input) is kept in the browser's storage or URL. An output-only adapter that delivers
// history in blocks (terminalHistory "blocks") shows loading until its end-of-history marker and idle after
// it, issues no command at open, and ends a history whose marker never comes at a bound.
// Needs MESH_CHROMIUM (skipped without it; MESH_REQUIRE_BROWSER=1 makes the absence a failure).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {build} from 'esbuild';
import {chromium, type Browser, type Page} from 'playwright-core';
import {BROWSER_LOCALE, READY_TIMEOUT_MS, chromiumLaunchOptions} from './helpers/browser-launch.ts';
import type {createTestTransport} from './helpers/test-transport.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const STATIC = path.join(ROOT, 'static');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

const LAYOUTS = [
  {name: 'desktop', options: {viewport: {width: 1000, height: 700}}},
  {name: 'phone', options: {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true}},
] as const;

// The page's entry, in place of static/local-entry.js: one live session whose host takes raw input.
const ENTRY = `
const json = (value) => new Response(JSON.stringify(value), {headers: {'Content-Type': 'application/json'}});
globalThis.listingOverride ??= null;
const routes = {
  '/api/sessions': () => json(globalThis.listingOverride ?? {mesh: [{id: 'zqtermsess', name: 'zqtermsess', kind: 'mesh', created: 1234, pty_capabilities: globalThis.switchTest ? ["acknowledged_input_v1"] : [],
    cwd: '/tmp/zqtermsess', pid: 7}], external: [], home: '/tmp', now: Date.now() / 1000, management: {state: 'observed', sessions: []}}),
  '/api/dirs': () => json([]),
  '/api/history': () => json({sessions: [], full: true, gen: 't'}),
};
globalThis.testTransport = MeshTestTransport.createTestTransport({routes, documents: 'unsupported',
  ...(globalThis.outputOnlyTest ? {terminalMode: 'output-only'} : {}),
  ...(globalThis.historyBlocksTest ? {terminalHistory: 'blocks'} : {})});
globalThis.bridgeCalls = [];
const verifiedBridge = globalThis.runnerBridgeTest ? {
  session: {name: 'zqtermsess', created: 1234},
  transport: testTransport.transport,
  close() { testTransport.transport.dispose(); },
  async requestInteractive() { bridgeCalls.push('consent'); return {state: 'granted', close() {},
    async input(bytes) { bridgeCalls.push('input:' + new TextDecoder().decode(bytes)); return true; },
    async resize(rows, cols) { bridgeCalls.push('resize:' + rows + 'x' + cols);
      return {accepted: true, rows, cols, owner: 'you'}; }}; },
} : null;
const source = globalThis.directMarkerTest ? {
  open: () => testTransport.transport.open(),
  request: (...args) => testTransport.transport.request(...args),
  openTerminal(spec, events) {
    const ports = new MessageChannel();
    ports.port1.onmessage = ({data}) => events.frame(data);
    globalThis.testDirectPort = ports.port2;
    return testTransport.transport.openTerminal(spec, events);
  },
  onUnavailable: listener => testTransport.transport.onUnavailable(listener),
  dispose: () => testTransport.transport.dispose(),
} : null;
if (globalThis.switchTest) {
  document.body.classList.add('public-account-auth-enabled');
  document.head.insertAdjacentHTML('beforeend', '<meta name="mesh-public-runner-app" content="v1">');
  globalThis.nextAdapter = () => MeshTestTransport.createTestTransport({routes, documents: 'unsupported'});
}
globalThis.started = verifiedBridge
  ? RunnerInteractiveBridge.prepareInteractiveRunnerTransport(verifiedBridge, new AbortController().signal)
    .then(transport => MeshUI.start({transport, storagePrefix: 'adapter'}))
  : MeshUI.start({transport: source ? MeshReadOnlyRemote.createReadOnlyRemoteTransport(source)
    : testTransport.transport, storagePrefix: 'adapter'});
globalThis.startOutcome = started.then(() => 'started', error => error?.name ?? String(error));
`;

declare const testTransport: ReturnType<typeof createTestTransport>;
declare const startOutcome: Promise<string>;
declare const started: Promise<{refresh(): Promise<unknown>}>;
declare global { var outputOnlyTest: boolean | undefined; var historyBlocksTest: boolean | undefined;
  var directMarkerTest: boolean | undefined; var runnerBridgeTest: boolean | undefined;
  var listingOverride: unknown; var testDirectPort: MessagePort; var bridgeCalls: string[]; }
declare const active: {term: {buffer: {active: {length: number; getLine(y: number): {translateToString(trim: boolean): string} | undefined}}};
  refit(): void; sendSize(force?: boolean): void; takeSize(): boolean; redraw(): void;
  conn?: {terminal?: {state: string}; pty?: {owner: string}}} | null;
declare function openSession(id: string): void;
declare function histCardHtml(detail: Record<string, unknown>, live: null): string;

describe('a terminal through a transport adapter', {skip}, () => {
  let server: http.Server;
  let origin = '';
  let browser: Browser;
  let transportScript = '';
  let readonlyScript = '';
  let bridgeScript = '';
  const upgrades: string[] = [];

  before(async () => {
    const bundle = await build({entryPoints: [path.join(ROOT, 'tests/helpers/test-transport.ts')], bundle: true,
      format: 'iife', target: 'es2022', write: false});
    transportScript = bundle.outputFiles[0]!.text;
    const readonlyBundle = await build({entryPoints: [path.join(ROOT, 'static/readonly-remote-transport.ts')], bundle: true,
      format: 'iife', globalName: 'MeshReadOnlyRemote', target: 'es2022', write: false});
    readonlyScript = readonlyBundle.outputFiles[0]!.text;
    const bridgeBundle = await build({entryPoints: [path.join(ROOT, 'static/runner-interactive-transport.ts')],
      bundle: true, format: 'iife', globalName: 'RunnerInteractiveBridge', target: 'es2022', write: false});
    bridgeScript = bridgeBundle.outputFiles[0]!.text;
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://fixture').pathname;
      if (pathname === '/test/transport.js' || pathname === '/test/entry.js' ||
          pathname === '/test/readonly.js' || pathname === '/test/bridge.js') {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(pathname === '/test/entry.js' ? ENTRY : pathname === '/test/readonly.js' ? readonlyScript :
          pathname === '/test/bridge.js' ? bridgeScript : transportScript);
        return;
      }
      const file = pathname === '/' || pathname === '/local' ? path.join(STATIC, 'index.html')
        : pathname.startsWith('/static/') ? path.resolve(STATIC, decodeURIComponent(pathname.slice('/static/'.length))) : null;
      if (!file || !file.startsWith(STATIC) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        response.writeHead(404); response.end(); return;
      }
      let body: string | Buffer = fs.readFileSync(file);
      if (pathname === '/') {
        body = body.toString('utf8').replace(/<!-- mesh:local-entry:start -->[^]*<!-- mesh:local-entry:end -->/,
          '<script src="/test/transport.js"></script><script src="/test/readonly.js"></script><script src="/test/bridge.js"></script><script src="/test/entry.js"></script>');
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

  // The far end of channel `index`: it accepts, binds the session and sends a replay with `banner`.
  const accept = (page: Page, index: number, banner: string) => page.evaluate(([index, banner]) => {
    const terminal = testTransport.terminals[index as number]!;
    terminal.open();
    terminal.frame(JSON.stringify({t: 'bound', name: 'zqtermsess', created: 1234}));
    terminal.frame([...new TextEncoder().encode(`${banner}\r\n`)]);
  }, [index, banner] as const);
  // Waits until the active terminal's screen shows `text`.
  const shows = (page: Page, text: string) => page.waitForFunction(text => {
    const buffer = active!.term.buffer.active;
    for (let y = 0; y < buffer.length; y++) if (buffer.getLine(y)?.translateToString(true).includes(text)) return true;
    return false;
  }, text);
  // The raw input bytes channel `index` received, as text.
  const typed = (page: Page, index: number) => page.evaluate(index => testTransport.terminals[index]!.sent
    .filter(frame => typeof frame !== 'string').map(frame => new TextDecoder().decode(new Uint8Array(frame as number[]))).join(''), index);
  const type = async (page: Page, text: string) => {
    await page.locator('.pane.active .xterm-helper-textarea').focus();
    await page.keyboard.type(text);
  };

  for (const layout of LAYOUTS) {
    test(layout.name + ': paired workspace tabs group sessions in the application drawer', {timeout: 30000}, async () => {
      const page = await browser.newPage({...layout.options, locale: BROWSER_LOCALE});
      try {
        page.setDefaultTimeout(4000);
        await page.addInitScript(() => { (window as any).switchTest = true; });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        if (layout.name === 'phone') {
          await page.evaluate(() => openSession('zqtermsess'));
          await page.waitForFunction(() => testTransport.terminals.length === 1);
          await accept(page, 0, 'REMOTE PANEL');
          await shows(page, 'REMOTE PANEL');
        }
        const discovery = await build({entryPoints: [path.join(STATIC, 'remote-runner-discovery.ts')],
          bundle: true, write: false, format: 'iife', globalName: 'WorkspaceFixture', target: 'es2022'});
        await page.addScriptTag({content: discovery.outputFiles[0]!.text});
        await page.evaluate(() => {
          const host = document.createElement('section');
          document.body.append(host);
          const panel = (window as any).WorkspaceFixture.mountRemoteRunnerDiscovery(host,
            (key: string) => key, async () => Response.json([{registration_id: 'reg', runner_id: 'run'}]),
            5000, 5000, {show() {}, finished() {}});
          window.addEventListener('fixture-disconnect', () => panel.signedOut(), {once: true});
          panel.signedIn(async (runner: unknown, signal: AbortSignal) => {
            await panel.selectRunnerSession(runner, [{name: 'one', created: 1,
              display: {label: 'Docs', folder: 'Notes', project: 'Build', pinned: false, rank: 1}}], signal);
            return 'pending';
          });
        });
        await page.waitForSelector('button[data-runner-select]', {state: 'attached'});
        await page.locator('button[data-runner-select]').evaluate(el => (el as HTMLElement).click());
        const group = page.locator('.account-runner-session-menu li.group');
        await group.waitFor({state: 'attached'});
        if (layout.name === 'phone' && await page.locator('#btn-menu').getAttribute('aria-expanded') !== 'true')
          await page.locator('#btn-menu').tap();
        assert.equal(await group.textContent(), 'Notes (1)');
        const filters = page.locator('#mobile-session-filters');
        if (layout.name === 'phone') {
          assert.equal(await filters.isVisible(), false, 'paired rows have no decision or unread state');
          await page.locator('#filter').fill('absent');
          assert.equal(await group.isVisible(), false);
          await page.locator('#filter').fill('');
          assert.equal(await group.isVisible(), true);
        }
        await page.locator('#list').evaluate(el => { (el as HTMLElement).hidden = true; });
        for (const [tab, title] of [['projects','Build (1)'], ['sessions','Notes (1)'], ['projects','Build (1)']]) {
          const button = page.locator('#btn-' + tab);
          if (layout.name === 'phone') await button.tap();
          else await button.click();
          assert.equal(await button.getAttribute('aria-pressed'), 'true');
          assert.equal(await group.textContent(), title);
          assert.equal(await page.locator('.account-runner-session-menu button .name').isVisible(), true);
        }
        if (layout.name === 'phone') {
          // Selecting a terminal panel while the remote Projects tab is open
          // returns the paired workspace to Sessions and shows that terminal.
          await page.locator('#btn-close-sessions').tap();
          await page.locator('#btn-mobile-panels').tap();
          await page.locator('#mobile-panels-list .mobile-panel-row > button:first-child')
            .filter({hasText: 'zqtermsess'}).tap();
          assert.equal(await page.locator('#btn-sessions').getAttribute('aria-pressed'), 'true');
          assert.equal(await page.locator('#btn-projects').getAttribute('aria-pressed'), 'false');
          assert.equal(await group.textContent(), 'Notes (1)');
          assert.equal(await page.locator('.pane.active .term').isVisible(), true);
          await shows(page, 'REMOTE PANEL');
          await page.locator('#btn-menu').tap();
          await page.locator('#btn-projects').tap();
        }
        await page.evaluate(() => { window.dispatchEvent(new Event('fixture-disconnect')); });
        assert.equal(await page.locator('.account-runner-session-menu').count(), 0);
        if (layout.name === 'phone') {
          await page.locator('#list').evaluate(el => { (el as HTMLElement).hidden = false; });
          assert.equal(await filters.isVisible(), true, 'native filters return with the local list');
        }
        assert.equal(await page.locator('#btn-sessions').getAttribute('aria-pressed'), 'true');
        assert.equal(await page.locator('#btn-projects').getAttribute('aria-pressed'), 'false');
      } finally { await page.close(); }
    });

    if (layout.name === 'phone') for (const reason of ['expiry', 'disconnect'] as const) {
      test(`an unsent line stays local on ${reason} during replacement inventory`, {timeout: 30000}, async () => {
        const page = await browser.newPage({...layout.options, locale: BROWSER_LOCALE});
        try {
          page.setDefaultTimeout(5000);
          await page.addInitScript(() => { (window as any).switchTest = true; });
          await page.goto(origin);
          assert.equal(await page.evaluate(() => startOutcome), 'started');
          await page.evaluate(() => openSession('zqtermsess'));
          await page.waitForFunction(() => testTransport.terminals.length === 1);
          await accept(page, 0, 'BOUND');
          await shows(page, 'BOUND');
          await page.locator('#line-text').fill('unsent note');
          await page.evaluate(async () => {
            const runtime = await started as any, w = window as any;
            if (!runtime.canSwitch(true)) throw Error('recovery unavailable');
            runtime.suspendForSwitch();
            const next = w.nextAdapter();
            w.nextTransport = next;
            const source = next.transport;
            const transport = {...source, request: async (path: string, init: RequestInit) => {
              if (path.startsWith('/api/sessions')) await new Promise<void>(resolve => { w.releaseInventory = resolve; });
              return source.request(path, init);
            }};
            w.replacing = runtime.replaceForSwitch({transport, storagePrefix: 'adapter'}).then(() => true, () => false);
          });
          await page.waitForFunction(() => !!(window as any).releaseInventory);
          assert.deepEqual(await page.evaluate(async reason => {
            const runtime = await started as any, w = window as any;
            const target = runtime.savedDraftTarget();
            const allowed = runtime.canResumeDraft(target);
            runtime.offerExpiredDraft({...target, created: 1235});
            if (document.querySelector('#expired-phone-draft')) throw Error('wrong incarnation');
            if (reason === 'disconnect') w.nextTransport.becomeUnavailable();
            else runtime.offerExpiredDraft(target);
            w.releaseInventory();
            return [target, allowed, await w.replacing];
          }, reason), [{name: 'zqtermsess', created: 1234}, false, false]);
          const dialog = page.locator('#expired-phone-draft');
          assert.equal(await dialog.locator('textarea').inputValue(), 'unsent note');
          assert.equal(await typed(page, 0), '');
          assert.equal(await page.evaluate(() => (window as any).nextTransport.terminals.length), 0);
          const reload = page.locator('.account-remote-recovery button');
          if (reason === 'disconnect') {
            // Mount the real reconnect action against the same in-memory page.
            const entry = fs.readFileSync(path.join(STATIC, 'public-account-entry.ts'), 'utf8');
            const account = await build({stdin: {resolveDir: STATIC, loader: 'ts',
              contents: entry + '\nwindow.started.then(page => { interactivePage = page; showInteractiveRecovery(); });'},
              bundle: true, write: false});
            await page.addScriptTag({content: account.outputFiles[0]!.text});
            await dialog.locator('button:not(.primary):not(.ghost)').click();
            assert.equal(await dialog.isVisible(), false);
            await reload.click();
            await dialog.waitFor({state: 'visible'});
            assert.equal(await dialog.locator('textarea').inputValue(), 'unsent note');
            assert.equal(await typed(page, 0), '');
          }
          await dialog.locator('.ghost').click();
          assert.equal(await page.evaluate(async () => (await started as any).savedDraftTarget()), null);
          if (reason === 'disconnect') {
            await Promise.all([page.waitForEvent('load', {timeout: 5000}), reload.click()]);
            assert.equal(await dialog.count(), 0);
          }
        } finally { await page.close(); }
      });
    }

    test(`${layout.name}: switch hosted terminal adapters in place`, {timeout: 30_000}, async () => {
      const page = await browser.newPage({...layout.options, locale: BROWSER_LOCALE});
      try {
        await page.addInitScript(() => { (window as any).switchTest = true; });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        for (const id of ['zqtermsess', 'second', 'zqtermsess']) {
          await page.evaluate(id => openSession(id), id);
          await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: 5000});
          assert.equal(await page.evaluate(() => testTransport.terminals[0]!.spec.name), id);
          await page.evaluate(name => {
            const terminal = testTransport.terminals[0]!;
            terminal.open();
            terminal.frame(JSON.stringify({t: 'bound', name, created: 1234}));
            terminal.frame([...new TextEncoder().encode('BOUND')]);
            terminal.frame(JSON.stringify({t: 'input_capability', created: 1234, id: terminal.spec.inputAck!.id, supported: true}));
          }, id);
          await shows(page, 'BOUND');
          const deferred = await page.evaluate(async () => {
            const pane = active as any, runtime = await started as any;
            pane.conn.replaying = true;
            pane.send('test\r', true);
            const state = [pane.conn.queuedHumanInput.length, pane.inputAck.pendingBytes, runtime.canSwitch()];
            pane.conn.replaying = false;
            pane.flushReplayInput(pane.conn);
            return state;
          });
          assert.deepEqual(deferred, [1, 0, false]);
          await page.waitForFunction(() => testTransport.terminals[0]!.sent.some(frame => typeof frame !== 'string'),
            null, {timeout: 3000});
          assert.equal(await page.evaluate(async () => {
            const terminal = testTransport.terminals[0]!;
            const bytes = terminal.sent.find(frame => typeof frame !== 'string') as number[];
            const seq = new DataView(new Uint8Array(bytes).buffer).getInt32(0, false);
            const runtime = await started as any;
            if (runtime.canSwitch() || runtime.canSwitch(true)) throw new Error('switch allowed with pending bytes');
            terminal.frame(JSON.stringify({t: 'input_ack', created: 1234, id: terminal.spec.inputAck!.id,
              seq, input_ack: true}));
            return seq;
          }), 1);
          if (id === 'zqtermsess' && await page.evaluate(() => !!listingOverride)) {
            if (layout.name === 'phone') {
              const draft = page.locator('#line-text');
              await draft.fill('unsent note');
              assert.deepEqual(await page.evaluate(async () => {
                const runtime = await started as any;
                return [runtime.canSwitch(), runtime.canSwitch(true)];
              }), [false, true], 'only network recovery can suspend with an editable phone draft');
              await page.evaluate(async () => {
                const runtime = await started as any, w = window as any;
                runtime.suspendForSwitch();
                if (runtime.canLeaveAfterLoss() || !runtime.canResumeDraft({name: 'zqtermsess', created: 1234}) ||
                    runtime.canResumeDraft({name: 'second', created: 1234}) ||
                    runtime.canResumeDraft({name: 'zqtermsess', created: 1235}))
                  throw new Error('an unsent line must stay in the same page and terminal incarnation');
                w.testTransport = w.nextAdapter();
                await runtime.replaceForSwitch({transport: w.testTransport.transport, storagePrefix: 'adapter'});
              });
              await page.evaluate(() => openSession('zqtermsess'));
              await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: 5000});
              await page.evaluate(() => {
                const terminal = testTransport.terminals[0]!;
                terminal.open();
                terminal.frame(JSON.stringify({t: 'bound', name: 'zqtermsess', created: 1234}));
              });
              assert.equal(await draft.inputValue(), 'unsent note');
              assert.equal(await page.evaluate(() =>
                testTransport.terminals[0]!.sent.some(frame => typeof frame !== 'string')), false);
              await page.evaluate(async () => {
                const runtime = await started as any;
                runtime.suspendForSwitch();
                Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (s: string) => {
                  (window as any).localCopy = s;
                }}});
                window.dispatchEvent(new Event('mesh-account-expired'));
                runtime.offerExpiredDraft({name: 'zqtermsess', created: 1235});
                if (document.querySelector('#expired-phone-draft')) throw Error('wrong incarnation');
                runtime.offerExpiredDraft({name: 'zqtermsess', created: 1234});
              });
              const recovery = page.locator('#expired-phone-draft');
              assert.equal(await recovery.locator('textarea').inputValue(), 'unsent note');
              await recovery.locator('button:not(.primary):not(.ghost)').click();
              assert.equal(await recovery.isVisible(), false);
              await page.locator('#reopen-phone-draft').click({timeout: 3000});
              await recovery.locator('.primary').click();
              assert.equal(await page.evaluate(() => (window as any).localCopy), 'unsent note');
              await recovery.locator('.ghost').click();
              assert.equal(await page.evaluate(async () => (await started as any).canLeaveAfterLoss()), true);
              assert.equal(await page.evaluate(() =>
                testTransport.terminals[0]!.sent.some(frame => typeof frame !== 'string')), false);
            }
            break;
          }
          await page.evaluate(async name => {
            const runtime = await started as any;
            if (!runtime.canSwitch()) throw new Error('switch blocked');
            const pane = active as any;
            if (!pane.inputAcks.size) throw new Error('missing acknowledged input actor');
            runtime.suspendForSwitch();
            if (pane.inputAcks.size || pane.inputLeases.size || pane.inputAck || pane.inputLease)
              throw new Error('previous input actor survived transport replacement');
            const w = window as any;
            w.testTransport = w.nextAdapter();
            w.listingOverride = {mesh: [{id: name, name, created: 1234, kind: 'mesh',
              pty_capabilities: ['acknowledged_input_v1'], cwd: '/tmp', pid: 7}], external: [], home: '/tmp', now: Date.now() / 1000, management: {state: 'observed', sessions: []}};
            await runtime.replaceForSwitch({transport: w.testTransport.transport, storagePrefix: 'adapter'});
          }, id === 'second' ? 'zqtermsess' : 'second');
        }
      } finally { await page.close(); }
    });

    test(`${layout.name}: an injected direct channel shows output and an outage leaves local sessions usable`,
      {timeout: 60_000}, async () => {
        const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(String(error)));
        try {
          await page.addInitScript(() => { globalThis.directMarkerTest = true; });
          await page.goto(origin);
          assert.equal(await page.evaluate(() => startOutcome), 'started');
          const historyActions = await page.evaluate(() => histCardHtml({agent: 'codex', id: 'remote-history',
            cwd: '/tmp/remote-history', started: 1, updated: 2, tin: 0, tcr: 0, tcw: 0,
            n_user: 0, n_assistant: 0, bytes: 0, resumable: true, deletable: true}, null));
          assert.ok(!historyActions.includes('data-hact="resume"'), 'remote history cannot offer a local resume');
          assert.ok(!historyActions.includes('data-hact="delete"'), 'remote history cannot offer a local delete');
          await page.evaluate(() => openSession('zqtermsess'));
          await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
          assert.equal(await page.evaluate(() => testTransport.terminals[0]!.spec.mode), 'output-only');
          await accept(page, 0, 'REMOTEHISTORY');
          await page.evaluate(() => {
            testTransport.terminals[0]!.historyEnd();
            testDirectPort.postMessage(new TextEncoder().encode('DIRECTMARKER').buffer);
          });
          await shows(page, 'DIRECTMARKER');
          assert.deepEqual(await page.evaluate(() => testTransport.terminals[0]!.sent), []);
          await page.evaluate(() => testTransport.becomeUnavailable('coordination lost'));
          await page.waitForFunction(() => testTransport.terminals[0]!.state === 'closed');

          const local = await context.newPage();
          local.on('pageerror', error => errors.push(String(error)));
          await local.route('**/api/sessions', route => route.fulfill({status: 200, contentType: 'application/json',
            body: JSON.stringify({mesh: [{id: 'local-session', name: 'local-session', kind: 'mesh', created: 5678,
              pty_capabilities: [], cwd: '/tmp/local-session', pid: 8}], external: [], home: '/tmp',
            now: Date.now() / 1000, management: {state: 'observed', sessions: []}})}));
          await local.goto(`${origin}local`);
          await local.getByText('local-session', {exact: true}).first().waitFor({timeout: READY_TIMEOUT_MS});
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      });

    test(`${layout.name}: attach, type and reconnect through the adapter`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const errors: string[] = [], sockets: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      page.on('websocket', socket => sockets.push(socket.url()));
      try {
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        const spec = await page.evaluate(() => JSON.parse(JSON.stringify(testTransport.terminals[0]!.spec)));
        assert.equal(spec.name, 'zqtermsess');
        assert.equal(spec.created, 1234);
        assert.equal(spec.inputAck, null);
        assert.ok(spec.rows > 0 && spec.cols > 0);

        await accept(page, 0, 'ZQBANNERONE');
        await page.waitForFunction(() => active?.conn?.terminal?.state === 'open');
        await shows(page, 'ZQBANNERONE');
        await type(page, 'echo zqone');
        await page.waitForFunction(() => testTransport.terminals[0]!.sent.filter(frame => typeof frame !== 'string').length >= 10);
        assert.equal(await typed(page, 0), 'echo zqone');
        // The pane's own text frames: the input lease and its size, as on a local socket.
        const control = await page.evaluate(() => testTransport.terminals[0]!.sent.filter(frame => typeof frame === 'string')
          .map(frame => JSON.parse(frame as string).t));
        assert.ok(control.includes('h') && control.includes('r'), `lease and resize frames: ${control}`);

        // The far end drops the channel: the pane says so, then opens another through the same adapter.
        await page.evaluate(() => testTransport.terminals[0]!.close('closed'));
        await page.waitForFunction(() => testTransport.terminals.length === 2, null, {timeout: READY_TIMEOUT_MS});
        assert.deepEqual(await page.evaluate(() => JSON.parse(JSON.stringify(testTransport.terminals[1]!.spec))), spec);
        await accept(page, 1, 'ZQBANNERTWO');
        await page.waitForFunction(() => active?.conn?.terminal?.state === 'open');
        await shows(page, 'ZQBANNERTWO');
        await type(page, 'zqtwo');
        await page.waitForFunction(() => testTransport.terminals[1]!.sent.filter(frame => typeof frame !== 'string').length >= 5);
        assert.equal(await typed(page, 1), 'zqtwo');
        assert.equal(await typed(page, 0), 'echo zqone', 'nothing more on the closed channel');

        // Under another adapter nothing the session gives is kept in this browser: not its name, output or input.
        const kept = await page.evaluate(() => JSON.stringify({href: location.href, history: history.state,
          local: Object.entries(localStorage), session: Object.entries(sessionStorage)}));
        for (const secret of ['zqtermsess', 'ZQBANNER', 'zqone', 'zqtwo']) assert.ok(!kept.includes(secret), `${secret} kept: ${kept}`);
        assert.deepEqual(sockets, [], 'no WebSocket in the page');
        assert.deepEqual(upgrades, [], 'no WebSocket reaches the page origin');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    test(`${layout.name}: output-only terminals render and never emit input or resize frames`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      try {
        await page.addInitScript(() => { globalThis.outputOnlyTest = true; });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        const spec = await page.evaluate(() => JSON.parse(JSON.stringify(testTransport.terminals[0]!.spec)));
        assert.equal(spec.mode, 'output-only');
        assert.equal(spec.inputAck, null);
        await accept(page, 0, 'READONLYREPLAY');
        await page.waitForFunction(() => active?.conn?.terminal?.state === 'open');
        await shows(page, 'READONLYREPLAY');
        await page.waitForFunction(() => !document.querySelector('.output-only-banner')?.hasAttribute('hidden'));
        assert.match(await page.locator('.output-only-banner:visible').first().innerText(), /read-only terminal/i);
        assert.equal(await page.locator('#keys').evaluate(element => (element as HTMLElement).hidden), true);
        assert.equal(await page.locator('#line').evaluate(element => (element as HTMLElement).hidden), true);

        // Live output still arrives after replay, including mouse-tracking modes.
        await page.evaluate(() => testTransport.terminals[0]!.frame([...new TextEncoder().encode('\x1b[?1000h\x1b[?1004hLIVEOUTPUT')]));
        await shows(page, 'LIVEOUTPUT');
        await page.locator('.pane.active .xterm-helper-textarea').focus();
        await page.keyboard.type('must-not-send');
        await page.keyboard.press('Enter');
        await page.evaluate(() => {
          const transfer = new DataTransfer(); transfer.setData('text/plain', 'paste-must-not-send');
          document.querySelector('.pane.active .term')!.dispatchEvent(new ClipboardEvent('paste',
            {bubbles: true, cancelable: true, clipboardData: transfer}));
        });
        const screen = page.locator('.pane.active .xterm-screen');
        const box = await screen.boundingBox();
        assert.ok(box);
        if (layout.name === 'phone') await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        else await screen.click({position: {x: box.width / 2, y: box.height / 2}});
        await page.evaluate(() => {
          active!.refit(); active!.sendSize(true); active!.takeSize(); active!.redraw();
        });
        await page.setViewportSize({width: layout.name === 'phone' ? 360 : 1100, height: 760});
        await page.waitForTimeout(100);
        assert.deepEqual(await page.evaluate(() => testTransport.terminals[0]!.sent), [], 'keyboard, paste, pointer/touch and layout emitted no frames');

        await page.evaluate(() => testTransport.terminals[0]!.close('closed'));
        await page.waitForFunction(() => testTransport.terminals.length === 2, null, {timeout: READY_TIMEOUT_MS});
        assert.equal(await page.evaluate(() => testTransport.terminals[1]!.spec.mode), 'output-only');
        assert.equal(await page.evaluate(() => testTransport.terminals[1]!.spec.inputAck), null);
        await accept(page, 1, 'READONLYRECONNECT');
        await page.waitForFunction(() => active?.conn?.terminal?.state === 'open');
        await shows(page, 'READONLYRECONNECT');
        await page.keyboard.type('still-read-only');
        await page.waitForTimeout(100);
        assert.deepEqual(await page.evaluate(() => testTransport.terminals.map(terminal => terminal.sent)), [[], []]);

        // A stale row cannot keep an explicitly revoked incarnation alive. Closing its pane
        // detaches the channel, so later listing polls cannot reconnect it.
        await page.evaluate(() => {
          globalThis.listingOverride = {mesh: [{id: 'zqtermsess', name: 'zqtermsess', kind: 'mesh', created: 1234,
            pty_capabilities: [], cwd: '/tmp/zqtermsess', pid: 7}], external: [], home: '/tmp', now: Date.now() / 1000,
          management: {state: 'observed', sessions: []}, transport_session_listing: {version: 1,
            coverage: {kind: 'scoped', scope: 'project-a'}, revoked: [{name: 'zqtermsess', created: 1234}]}};
          return started.then(control => control.refresh());
        });
        await page.waitForFunction(() => testTransport.terminals[1]!.state === 'closed');
        assert.equal(await page.evaluate(() => active?.conn ?? null), null, 'the revoked pane detached');
        // The visible-tab poll interval is four seconds; observe a full later poll as well as
        // the revocation-triggered refresh before asserting that reconnect stays prohibited.
        await page.waitForTimeout(4_500);
        assert.equal(await page.evaluate(() => testTransport.terminals.length), 2, 'revocation never opens a retry channel');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    test(`${layout.name}: output-only history in blocks: loading until the marker, idle after, nothing sent`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      const connection = () => page.locator('.pane.active .conn').innerText();
      try {
        await page.addInitScript(() => { globalThis.outputOnlyTest = true; globalThis.historyBlocksTest = true; });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        const requestsBefore = await page.evaluate(() => testTransport.requests.length);
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        assert.equal(await page.evaluate(() => testTransport.terminals[0]!.spec.mode), 'output-only');
        // The far end opens without a bound frame: none is needed, and none is fabricated.
        await page.evaluate(() => testTransport.terminals[0]!.open());
        await page.waitForFunction(() => active?.conn?.terminal?.state === 'open');
        assert.equal(await connection(), 'Connection: loading history…');
        await page.evaluate(() => {
          const terminal = testTransport.terminals[0]!;
          terminal.frame([...new TextEncoder().encode('HISTBLOCKONE\r\n')]);
          terminal.frame([...new TextEncoder().encode('HISTBLOCKTWO\r\n')]);
        });
        await shows(page, 'HISTBLOCKTWO');
        await page.waitForTimeout(200);
        assert.equal(await connection(), 'Connection: loading history…', 'blocks do not end the history');
        await page.evaluate(() => testTransport.terminals[0]!.historyEnd());
        await page.waitForFunction(() => document.querySelector('.pane.active .conn')?.textContent === 'Connection: connected');
        await shows(page, 'HISTBLOCKONE');
        // A silent terminal after the marker stays idle.
        await page.waitForTimeout(300);
        assert.equal(await connection(), 'Connection: connected');
        await page.evaluate(() => testTransport.terminals[0]!.frame([...new TextEncoder().encode('LIVEAFTERHISTORY')]));
        await shows(page, 'LIVEAFTERHISTORY');

        await page.locator('.pane.active .xterm-helper-textarea').focus();
        await page.keyboard.type('must-not-send');
        await page.keyboard.press('Enter');
        await page.evaluate(() => {
          const transfer = new DataTransfer(); transfer.setData('text/plain', 'paste-must-not-send');
          document.querySelector('.pane.active .term')!.dispatchEvent(new ClipboardEvent('paste',
            {bubbles: true, cancelable: true, clipboardData: transfer}));
        });
        const screen = page.locator('.pane.active .xterm-screen');
        const box = await screen.boundingBox();
        assert.ok(box);
        if (layout.name === 'phone') await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        else await screen.click({position: {x: box.width / 2, y: box.height / 2}});
        await page.evaluate(() => { active!.refit(); active!.sendSize(true); active!.takeSize(); active!.redraw(); });
        await page.setViewportSize({width: layout.name === 'phone' ? 360 : 1100, height: 760});
        await page.waitForTimeout(100);
        assert.deepEqual(await page.evaluate(() => testTransport.terminals[0]!.sent), [],
          'no command at open, and no input, paste, pointer or size frame after it');
        // POST /api/work/v1 is the project tracker's read endpoint (ocaml/work_read): a read, not a command.
        const commands = await page.evaluate(before => testTransport.requests.slice(before)
          .filter(request => request.method !== 'GET' && request.path !== '/api/work/v1')
          .map(request => `${request.method} ${request.path}`), requestsBefore);
        assert.deepEqual(commands, [], 'opening the pane sends no command through requests either');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    test(`${layout.name}: scoped minimal session starts with output-only history blocks`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      try {
        await page.addInitScript(() => {
          globalThis.outputOnlyTest = true;
          globalThis.historyBlocksTest = true;
          globalThis.listingOverride = {
            mesh: [{kind: 'mesh', id: 'zqtermsess', name: 'zqtermsess', created: 1234}], external: [],
            transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'opaque-scope'}},
          };
        });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        assert.equal(await page.evaluate(() => testTransport.terminals[0]!.spec.mode), 'output-only');
        await page.evaluate(() => {
          const terminal = testTransport.terminals[0]!;
          terminal.open();
          terminal.frame(JSON.stringify({t: 'bound', name: 'zqtermsess', created: 1234}));
          terminal.frame([...new TextEncoder().encode('INTERACTIVEHISTORY')]);
        });
        await shows(page, 'INTERACTIVEHISTORY');
        assert.equal(await page.locator('.pane.active .conn').innerText(), 'Connection: loading history…');
        await page.evaluate(() => testTransport.terminals[0]!.historyEnd());
        await page.waitForFunction(() => document.querySelector('.pane.active .conn')?.textContent === 'Connection: connected');
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });

    test(`${layout.name}: interactive history remains loading across multiple blocks`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      try {
        await page.addInitScript(() => {
          globalThis.historyBlocksTest = true;
          globalThis.listingOverride = {
            mesh: [{kind: 'mesh', id: 'zqtermsess', name: 'zqtermsess', created: 1234,
              pty_capabilities: []}], external: [], management: {state: 'observed'},
            transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'opaque-scope'}},
          };
        });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        assert.notEqual(await page.evaluate(() => testTransport.terminals[0]!.spec.mode), 'output-only');
        await page.evaluate(() => {
          const terminal = testTransport.terminals[0]!;
          terminal.open();
          terminal.frame(JSON.stringify({t: 'bound', name: 'zqtermsess', created: 1234}));
          terminal.frame([...new TextEncoder().encode('INTERACTIVEBLOCKONE')]);
          terminal.frame([...new TextEncoder().encode('INTERACTIVEBLOCKTWO')]);
        });
        await shows(page, 'INTERACTIVEBLOCKTWO');
        assert.equal(await page.locator('.pane.active .conn').innerText(), 'Connection: loading history…');
        await page.evaluate(() => testTransport.terminals[0]!.historyEnd());
        await page.waitForFunction(() => document.querySelector('.pane.active .conn')?.textContent === 'Connection: connected');
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });

    test(`${layout.name}: verified bridge starts the existing UI after history and consent`,
      {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      try {
        await page.addInitScript(() => {
          globalThis.runnerBridgeTest = true;
          globalThis.listingOverride = {
            mesh: [{kind: 'mesh', id: 'zqtermsess', name: 'zqtermsess', created: 1234,
              pty_capabilities: ['acknowledged_input_v1']}], external: [],
            management: {state: 'observed'},
            transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'opaque-scope'}},
          };
        });
        await page.goto(origin);
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        assert.equal(await page.evaluate(() => bridgeCalls.length), 0);
        assert.equal(await page.evaluate(() => testTransport.terminals[0]!.spec.mode), 'output-only');
        await page.evaluate(() => {
          const terminal = testTransport.terminals[0]!;
          terminal.open();
          terminal.frame([...new TextEncoder().encode('VERIFIEDBRIDGEHISTORY')]);
          terminal.historyEnd();
        });
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        assert.equal(await page.evaluate(() => bridgeCalls.filter(item => item === 'consent').length), 1);
        await page.evaluate(() => openSession('zqtermsess'));
        await shows(page, 'VERIFIEDBRIDGEHISTORY');
        await page.waitForFunction(() => document.querySelector('.pane.active .conn')?.textContent === 'Connection: connected');
        await page.evaluate(() => testTransport.terminals[0]!.frame(JSON.stringify({t: 's', rows: 40, cols: 100,
          owner: 'other'})));
        await page.waitForFunction(() => active?.conn?.pty?.owner === 'other');
        assert.equal(await page.evaluate(() => meshContext?.capabilities.terminalSizeTakeover), false);
        const beforeTake = await page.evaluate(() => bridgeCalls.filter(item => item.startsWith('resize:')).length);
        assert.equal(await page.evaluate(() => active!.takeSize()), false,
          'a claim-only remote transport must refuse takeover before changing page ownership');
        assert.equal(await page.evaluate(() => active?.conn?.pty?.owner), 'other');
        assert.equal(await page.locator('.pane.active .size-banner').isHidden(), true);
        assert.equal(await page.evaluate(() => bridgeCalls.filter(item => item.startsWith('resize:')).length), beforeTake);
        await type(page, 'x');
        await page.waitForFunction(() => bridgeCalls.some(item => item === 'input:x'));
        assert.deepEqual(errors, []);
      } finally {await context.close();}
    });

    test(`${layout.name}: output-only history whose marker never comes ends at the bound, live output kept`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      const connection = () => page.locator('.pane.active .conn').innerText();
      try {
        await page.clock.install();
        await page.addInitScript(() => { globalThis.outputOnlyTest = true; globalThis.historyBlocksTest = true; });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        // A silent terminal whose adapter never sends the marker.
        await page.evaluate(() => testTransport.terminals[0]!.open());
        await page.waitForFunction(() => active?.conn?.terminal?.state === 'open');
        assert.equal(await connection(), 'Connection: loading history…');
        await page.clock.fastForward(16_000);
        await page.waitForFunction(() => document.querySelector('.pane.active .conn')?.textContent
          === 'Connection: history may be incomplete; showing live output');
        assert.equal(await page.locator('.pane.active .conn').evaluate(element => element.classList.contains('bad')), false,
          'a plain status, not an error');
        await page.evaluate(() => testTransport.terminals[0]!.frame([...new TextEncoder().encode('LIVEPASTBOUND')]));
        await shows(page, 'LIVEPASTBOUND');
        await page.evaluate(() => testTransport.terminals[0]!.historyEnd());
        await page.evaluate(() => testTransport.terminals[0]!.frame([...new TextEncoder().encode('LIVEAFTERLATEMARKER')]));
        await shows(page, 'LIVEAFTERLATEMARKER');
        assert.deepEqual(await page.evaluate(() => testTransport.terminals[0]!.sent), []);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    test(`${layout.name}: output-only attach waits for a listed incarnation`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      try {
        await page.addInitScript(() => {
          globalThis.outputOnlyTest = true;
          globalThis.listingOverride = {mesh: [{id: 'zqtermsess', name: 'zqtermsess', kind: 'mesh'}], external: [], management: {state: 'observed', sessions: []}};
        });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForTimeout(100);
        assert.equal(await page.evaluate(() => testTransport.terminals.length), 0, 'an identity without creation time cannot open a terminal');
        await page.evaluate(() => {
          globalThis.listingOverride = {mesh: [{id: 'zqtermsess', name: 'zqtermsess', kind: 'mesh', created: 1234,
            pty_capabilities: [], cwd: '/tmp/zqtermsess', pid: 7}], external: [], management: {state: 'observed', sessions: []}};
          return started.then(control => control.refresh());
        });
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        assert.equal(await page.evaluate(() => testTransport.terminals[0]!.spec.created), 1234);
      } finally {
        await context.close();
      }
    });

    test(`${layout.name}: a complete omission ends a pane after scoped omission`, {timeout: 60_000}, async () => {
      const context = await browser.newContext({...layout.options, locale: BROWSER_LOCALE});
      const page = await context.newPage();
      try {
        await page.addInitScript(() => {
          globalThis.outputOnlyTest = true;
          globalThis.listingOverride = {mesh: [{id: 'zqtermsess', name: 'zqtermsess', kind: 'mesh', created: 1234,
            pty_capabilities: [], cwd: '/tmp/zqtermsess', pid: 7}], external: [], home: '/tmp',
          management: {state: 'observed', sessions: []}, transport_session_listing: {version: 1,
            coverage: {kind: 'scoped', scope: 'project-a'}}};
        });
        await page.goto(origin);
        assert.equal(await page.evaluate(() => startOutcome), 'started');
        await page.evaluate(() => openSession('zqtermsess'));
        await page.waitForFunction(() => testTransport.terminals.length === 1, null, {timeout: READY_TIMEOUT_MS});
        await accept(page, 0, 'SCOPEDOPEN');
        await page.waitForFunction(() => active?.conn?.terminal?.state === 'open');

        await page.evaluate(() => {
          globalThis.listingOverride = {mesh: [], external: [], management: {state: 'observed', sessions: []},
            transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'project-a'}}};
          return started.then(control => control.refresh());
        });
        assert.equal(await page.evaluate(() => active?.conn?.created), 1234, 'scope exit preserves the attached incarnation');
        assert.equal(await page.evaluate(() => testTransport.terminals[0]!.state), 'open');

        await page.evaluate(() => {
          globalThis.listingOverride = {mesh: [], external: [], management: {state: 'observed', sessions: []},
            transport_session_listing: {version: 1, coverage: {kind: 'complete'}}};
          return started.then(control => control.refresh());
        });
        await page.waitForFunction(() => active?.conn == null);
        assert.equal(await page.evaluate(() => testTransport.terminals[0]!.state), 'closed', 'complete omission detaches the old stream');
        assert.equal(await page.evaluate(() => testTransport.terminals.length), 1, 'ended incarnation is not reopened');
      } finally {
        await context.close();
      }
    });
  }
});
