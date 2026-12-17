// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A real browser opens a pinned static scene and offers later revisions.
// Replaces tests/browser/test_demo_scene_browser.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
//
// What the Python test did inside the server process is done here over HTTP: the scene catalog is the server's own
// (a temporary configuration directory per run), the markup of the v2 renderer is the one /demo-scene serves, a
// revision is read from the same route, and a session is ended on the PTY host's socket. The two catalog ids are random
// instead of the fixed 'aaa...'/'bbb...' pair; every assertion reads the actual id.
import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import type {Browser, BrowserContext, Page} from 'playwright-core';
import {closeContexts, gotoOk, hostList, launchBrowser, ownerPost, readyShellEnvironment, shellWithToken, signedContext, skip, sleep, ui, waitFor} from './browser-fixtures/batch2-support.ts';
import {request} from './ptyhost-wire-lib.ts';
import {TerminalMesh} from './terminal-browser-lib.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const active: any;
declare const panes: any[];
declare const demos: Map<string, any>;
declare const data: any;
declare const localMesh: Promise<unknown>;
declare const adlg: HTMLDialogElement;
declare function refresh(): void;
declare function openDemoScene(name: string, flag: boolean, demoId?: string): Promise<void>;
declare function checkDemoSceneUpdates(): Promise<void>;
declare function selectDemoScene(pane: unknown, demoId: string): Promise<void>;
declare function openDemoHistory(pane: unknown): Promise<void>;

type Json = Record<string, unknown>;
type Auth = Record<string, string>;

function scene(version: number, text: string): Json {
  return {format: 'mesh-scene-v0', version, title: 'Démo statique', theme: 'dark',
    nodes: [{type: 'card', children: [{type: 'heading', text}]},
      {type: 'status', label: 'Canal prêt à vérifier', state: 'warning'},
      {type: 'disclosure', summary: 'Voir les critères', children: [{type: 'text', text: 'Critère accepté'}]}]};
}

function interactiveScene(version: number, suffix = ''): Json {
  return {format: 'mesh-scene-v1', version, title: 'Démo interactive', theme: 'dark', initial: 'start', states: [
    {id: 'start', view: {format: 'mesh-view-v1', nodes: [{type: 'heading', text: `Départ${suffix}`},
      {type: 'text', text: '<img src="https://invalid.example/leak">'}]}, choices: [{label: 'Continuer', target: 'done'}]},
    {id: 'done', view: {format: 'mesh-view-v1', nodes: [{type: 'heading', text: `Arrivée${suffix}`}]},
      choices: [{label: 'Recommencer', target: 'start'}]},
  ]};
}

function gearScene(version = 0): Json {
  return {format: 'mesh-scene-v2', version, title: 'Engrenages', theme: 'dark', initial: 'start', states: [{id: 'start',
    view: {format: 'mesh-view-v2', nodes: [{type: 'row', children: [{type: 'gear', angle: 90}, {type: 'gear', angle: 270},
      {type: 'text', text: '<img src="/sink">'}]}]}, choices: []}]};
}

const FRAME = 'iframe.web:not([hidden])';

test('shell readiness skips empty and inherited snapshots and propagates read errors', async () => {
  const ready = 'LANG=C\0MESH_SESSION_TOKEN=fixture\0';
  const snapshots = ['', 'LANG=C\0', 'OTHER=MESH_SESSION_TOKEN=fixture\0', ready, 'unexpected extra read'];
  assert.equal(await readyShellEnvironment(() => snapshots.shift()!), ready);
  assert.equal(snapshots.length, 1);
  await assert.rejects(readyShellEnvironment(() => { throw new Error('shell exited'); }), /shell exited/);
});

describe('demo scenes', {skip}, () => {
  let mesh: TerminalMesh;
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  // A fresh mesh per test, as the Python fixture gave: persisted layout and session state never leaks into the next test.
  before(async () => { browser = await launchBrowser(); });
  after(async () => { await browser?.close(); });
  beforeEach(async () => { mesh = new TerminalMesh(); await mesh.start(); });
  afterEach(async () => {
    await closeContexts(contexts);
    await mesh.stop();
  });

  async function context(options: Parameters<typeof signedContext>[2] = {}): Promise<BrowserContext> {
    const made = await signedContext(browser, mesh, options);
    contexts.push(made);
    return made;
  }
  async function agent(route: string, auth: Auth, method: string, body?: unknown): Promise<Response> {
    return fetch(`${mesh.base}${route}`, {method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body)});
  }
  async function agentJson(route: string, auth: Auth, method: string, body?: unknown): Promise<any> {
    const response = await agent(route, auth, method, body);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  }
  const open = (auth: Auth): Promise<any> => agentJson('/api/demo-scene/@self/open', auth, 'POST');
  const created = async (name: string): Promise<number> => (await hostList(mesh)).find(row => row.name === name)!.created;

  /** An origin that records what reaches it (the exfiltration target). */
  async function sink(): Promise<{origin: string; hits: string[]; close: () => Promise<void>}> {
    const hits: string[] = [];
    const server = http.createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.writeHead(200, {'Access-Control-Allow-Origin': '*'}); res.end('sink'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits,
      close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })};
  }

  test('the v2 host renderer is bounded on desktop and phone', async () => {
    const name = 'demo-v2-render';
    const auth = await shellWithToken(mesh, name);
    await agentJson('/api/demo-scene/@self', auth, 'PUT', gearScene(0));
    const rendered = await fetch(`${mesh.base}/demo-scene/${name}/1?created=${await created(name)}`, {headers: {Authorization: `Bearer ${mesh.token()}`}});
    assert.equal(rendered.status, 200);
    const markup = await rendered.text();
    for (const viewport of [{width: 1100, height: 800}, {width: 390, height: 800}]) {
      const isolated = await browser.newContext({viewport, reducedMotion: 'reduce'});
      try {
        const tab = await isolated.newPage();
        const requests: string[] = [];
        tab.on('request', req => requests.push(req.url()));
        await tab.setContent(markup, {waitUntil: 'load'});
        assert.equal(await tab.locator('.gear').count(), 2);
        assert.equal(await tab.locator('img, script[src], iframe').count(), 0);
        assert.equal(await tab.locator('.state-view').textContent(), '⚙⚙<img src="/sink">');
        assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(requests.some(url => url.includes('/sink')), false);
        assert.equal(await tab.locator('.gear').first().evaluate(node => getComputedStyle(node).animationName), 'none');
      } finally { await isolated.close(); }
    }
  });

  test('an agent opens a pinned scene and the human accepts an update', async () => {
    const name = 'demo-scene-ui';
    const target = await sink();
    try {
      const auth = await shellWithToken(mesh, name);
      const tab = await (await context()).newPage();
      await gotoOk(tab, `${mesh.base}/#${name}`);
      await tab.waitForFunction(id => active?.id === id, name);
      await tab.waitForFunction(id => panes.length === 1 && panes[0].id === id, name);
      const requests: string[] = [];
      tab.on('request', req => requests.push(req.url()));
      await agentJson('/api/demo-scene/@self', auth, 'PUT', scene(0, `<img src="${target.origin}/leak">`));
      await open(auth);
      await tab.evaluate(() => refresh());
      await tab.waitForFunction(id => panes.some(pane => pane.id === id), `demo:${name}`);
      // On desktop, a demo is a companion to the agent, not a replacement for it.
      const agentBox = await tab.locator('.pane:has(.term:not([hidden]))').boundingBox();
      const demoBox = await tab.locator('.pane:has(iframe.web:not([hidden]))').boundingBox();
      assert.ok(agentBox !== null && demoBox !== null);
      assert.ok(agentBox.width >= 240 && demoBox.width >= 240);
      assert.ok(agentBox.x + agentBox.width <= demoBox.x);
      assert.equal(await tab.evaluate(() => active?.id), name);
      const frame = tab.frameLocator(FRAME);
      await frame.locator('h1').waitFor();
      assert.equal(await frame.locator('img, script, iframe').count(), 0);
      assert.equal(await frame.locator('h2').textContent(), `<img src="${target.origin}/leak">`);
      const status = frame.locator('.status.status-warning[role=status]');
      assert.equal(await status.textContent(), 'Canal prêt à vérifier');
      assert.equal(await frame.locator('details p').isVisible(), false);
      // The opaque frame's document can be ready before its compositor surface, and a click sent then never reaches
      // the summary. A target screenshot waits for that surface without sending any input.
      await frame.locator('details summary').screenshot();
      await frame.locator('details summary').click();
      await frame.locator('details p').waitFor({state: 'visible'});
      assert.equal(await frame.locator('details p').textContent(), 'Critère accepté');
      assert.equal(await tab.locator(FRAME).getAttribute('sandbox'), '');
      assert.equal(await frame.locator('body').evaluate(() => self.origin), 'null');
      assert.ok(['', 'blocked'].includes(await frame.locator('body').evaluate(() => { try { return document.cookie; } catch { return 'blocked'; } })));
      assert.equal(await frame.locator('body').evaluate(() => { try { return !!parent.document.body; } catch { return 'blocked'; } }), 'blocked');
      await agentJson('/api/demo-scene/@self', auth, 'PUT', scene(1, 'Nouvelle révision'));
      await tab.evaluate(() => refresh());
      const offer = tab.locator('.pane:has(iframe.web:not([hidden])) .demo-offer');
      await offer.waitFor({state: 'visible'});
      assert.equal(await frame.locator('h2').textContent(), `<img src="${target.origin}/leak">`);
      await offer.locator('button').click();
      await frame.locator('h2').filter({hasText: 'Nouvelle révision'}).waitFor();
      assert.equal(await tab.evaluate(id => demos.get(id).version, `demo:${name}`), 2);
      assert.equal(requests.some(url => url.startsWith(target.origin)), false);
      await sleep(100);
      assert.deepEqual(target.hits, [], 'the document reached the sink');
      const offered = await tab.evaluate(async () => {
        const id = 'demo:demo-scene-ui';
        const oldFetch = window.fetch;
        const pending: ((value: unknown) => void)[] = [];
        window.fetch = ((url: unknown, ...args: unknown[]) => String(url).includes('/api/demo-scene/demo-scene-ui?')
          ? new Promise(resolve => pending.push(resolve)) : (oldFetch as any)(url, ...args)) as typeof fetch;
        try {
          const first = checkDemoSceneUpdates();
          const second = checkDemoSceneUpdates();
          while (pending.length < 2) await new Promise(resolve => setTimeout(resolve, 0));
          const headers = {get: (header: string) => (header === 'X-Mesh-Frame-Sandbox' ? '' : null)};
          pending[1]!({ok: true, headers, json: async () => ({format: 'mesh-scene-v0', version: 4})});
          await second;
          pending[0]!({ok: true, headers, json: async () => ({format: 'mesh-scene-v0', version: 3})});
          await first;
          return demos.get(id).offeredVersion;
        } finally { window.fetch = oldFetch; }
      });
      assert.equal(offered, 4);
    } finally { await target.close(); }
  });

  test('v1 state is client-local, bounded and resets on a revision', async () => {
    const name = 'demo-v1-local-state';
    const auth = await shellWithToken(mesh, name);
    const demoId = (await agentJson('/api/demo-scene/@self/catalog', auth, 'POST', interactiveScene(0))).id as string;
    const desktop = await context({viewport: {width: 1100, height: 800}});
    const mobile = await context({viewport: {width: 390, height: 800}});
    const pages: Page[] = [await desktop.newPage(), await mobile.newPage()];
    for (const client of pages) {
      await gotoOk(client, `${mesh.base}/#${name}`);
      // The hash shows a provisional row at once; the first listing gives it its identity.
      await client.evaluate(() => localMesh.then(() => undefined));
      await client.waitForFunction(id => data.mesh.some((session: any) => session.id === id), name);
    }
    for (const client of pages) {
      await client.evaluate(([id, demo]) => openDemoScene(id!, true, demo), [name, demoId]);
      await client.waitForFunction(id => panes.some(pane => pane.id === id), `demo:${name}`);
      const frame = client.frameLocator(FRAME);
      await frame.getByRole('heading', {name: 'Départ'}).waitFor();
      assert.equal(await client.locator(FRAME).getAttribute('sandbox'), 'allow-scripts');
      assert.equal(await frame.locator('body').evaluate(() => self.origin), 'null');
      assert.equal(await frame.locator('body').evaluate(() => { try { return !!parent.document.body; } catch { return 'blocked'; } }), 'blocked');
      assert.equal(await frame.locator('main').evaluate(node => node.scrollWidth <= node.clientWidth), true);
      const box = await frame.getByRole('button', {name: 'Continuer'}).boundingBox();
      assert.ok(box !== null && box.height >= 44);
    }

    const [first, second] = pages as [Page, Page];
    const requests: string[] = [];
    first.on('request', req => requests.push(`${req.method()} ${req.url()}`));
    await first.evaluate(() => {
      const seen: unknown[] = [];
      (window as any).__meshSceneMessages = seen;
      addEventListener('message', event => seen.push(event.data));
    });
    const before = requests.length;
    await first.frameLocator(FRAME).getByRole('button', {name: 'Continuer'}).click();
    await first.frameLocator(FRAME).getByRole('heading', {name: 'Arrivée'}).waitFor();
    await sleep(100);
    // The click sends no request. The page's own periodic reads (the session listing, the catalog, the selected
    // revision: GET only) may land in the window; the Python test counted them too and was exposed to that race on a
    // loaded machine. They are the only ones let through: any write, or a read of anything else, fails.
    const background = /^GET http:\/\/[^/]+\/api\/(sessions\?|pins$|demo-scene\/[^/?]+\/(catalog|selected)\?created=)/;
    assert.deepEqual(requests.slice(before).filter(request => !background.test(request)), [], 'the click sent a request');
    assert.deepEqual(await first.evaluate(() => (window as any).__meshSceneMessages), []);
    assert.equal(await second.frameLocator(FRAME).getByRole('heading', {name: 'Départ'}).isVisible(), true);
    assert.equal(await first.frameLocator(FRAME).locator('img, iframe').count(), 0);
    assert.ok((await second.frameLocator(FRAME).locator('p').textContent())!.includes('<img'));

    await agentJson(`/api/demo-scene/@self/selected?demo_id=${demoId}`, auth, 'PUT', interactiveScene(1, ' v2'));
    await first.evaluate(() => checkDemoSceneUpdates());
    const offer = first.locator('.pane:has(iframe.web:not([hidden])) .demo-offer');
    await offer.waitFor({state: 'visible'});
    await offer.getByRole('button').click();
    await first.frameLocator(FRAME).getByRole('heading', {name: 'Départ v2'}).waitFor();
    await first.frameLocator(FRAME).getByRole('button', {name: 'Continuer'}).click();
    await first.frameLocator(FRAME).getByRole('heading', {name: 'Arrivée v2'}).waitFor();
    const pane = first.locator('.pane:has(iframe.web:not([hidden]))');
    await pane.locator('.demo-history').click();
    const dialog = first.locator('#dlg-demo-history');
    const revision = (version: number) => dialog.locator('.demo-history-row').filter({hasText: ui('demoCatalog.history.revision', {version})});
    await revision(1).getByRole('button', {name: ui('common.show')}).click();
    await first.frameLocator(FRAME).getByRole('heading', {name: 'Départ', exact: true}).waitFor();
    await pane.locator('.demo-history').click();
    await revision(1).getByRole('button', {name: ui('demoCatalog.history.restore')}).click();
    await dialog.getByRole('button', {name: ui('demo.restoreConfirm')}).click();
    await first.locator(`${FRAME}[src*="/${demoId}/3?"]`).waitFor();
    await first.frameLocator(FRAME).getByRole('heading', {name: 'Départ', exact: true}).waitFor();
    assert.deepEqual(await agentJson(`/api/demo-scene/@self/selected/revisions?demo_id=${demoId}`, auth, 'GET'),
      {demo_id: demoId, format: 'mesh-scene-v1', current: 3, versions: [1, 2, 3]});
    assert.equal(await second.frameLocator(FRAME).getByRole('heading', {name: 'Départ', exact: true}).isVisible(), true);
  });

  test("a phone's session menu returns to its demo", async () => {
    const name = 'demo-phone-return';
    const auth = await shellWithToken(mesh, name);
    const tab = await (await context({viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true})).newPage();
    await gotoOk(tab, `${mesh.base}/#${name}`);
    await tab.waitForFunction(id => active?.id === id, name);
    await agentJson('/api/demo-scene/@self', auth, 'PUT', scene(0, 'Démo à retrouver'));
    await open(auth);
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(id => active?.id === id, `demo:${name}`);
    await tab.locator('.pane.active [data-act="back"]').click();
    await tab.waitForFunction(id => active?.id === id, name);
    await tab.locator('.pane.active [data-act="more"]').click();
    await tab.getByRole('menuitem', {name: ui('paneActions.action.demo')}).click();
    await tab.waitForFunction(id => active?.id === id, `demo:${name}`);
    assert.equal(await tab.frameLocator(FRAME).locator('h2').textContent(), 'Démo à retrouver');
  });

  test('a phone switches between independent named demos', async () => {
    const name = 'demo-phone-catalog';
    const auth = await shellWithToken(mesh, name);
    const tab = await (await context({viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true})).newPage();
    await gotoOk(tab, `${mesh.base}/#${name}`);
    await tab.waitForFunction(id => active?.id === id, name);
    const firstId = (await agentJson('/api/demo-scene/@self/catalog', auth, 'POST', scene(0, 'Première démo'))).id as string;
    const secondId = (await agentJson('/api/demo-scene/@self/catalog', auth, 'POST', scene(0, 'Seconde démo'))).id as string;
    // The label shows the shortest id prefix (at least 6 characters) that no other demo shares.
    const labelOf = (id: string, other: string): string => {
      let length = 6;
      while (length < id.length && other.startsWith(id.slice(0, length))) length += 1;
      return `D\u00e9mo statique \u00b7 ${id.slice(0, length)}`;
    };
    await open(auth);
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(id => active?.id === id, `demo:${name}`);
    const frame = tab.frameLocator(FRAME);
    await frame.locator('h2').filter({hasText: 'Première démo'}).waitFor();
    const select = tab.locator('.pane.active .demo-switch select');
    assert.equal(await select.isVisible(), true);
    const bounds = await select.boundingBox();
    assert.ok(bounds !== null && bounds.x >= 0 && bounds.x + bounds.width <= 390);
    await select.selectOption(secondId);
    await frame.locator('h2').filter({hasText: 'Seconde démo'}).waitFor();
    const selectedAfterStaleOpen = await tab.evaluate(async ({sessionId, firstId, secondId}) => {
      const originalFetch = window.fetch;
      let release = (): void => undefined;
      let intercepted = (): void => undefined;
      const waiting = new Promise<void>(resolve => { intercepted = resolve; });
      window.fetch = ((url: unknown, ...args: unknown[]) => {
        if (String(url).includes(`/api/demo-scene/${sessionId}/selected?`) && String(url).includes(`demo_id=${firstId}`)) {
          return new Promise(resolve => {
            release = () => resolve((originalFetch as any)(url, ...args));
            intercepted();
          });
        }
        return (originalFetch as any)(url, ...args);
      }) as typeof fetch;
      try {
        const olderOpen = openDemoScene(sessionId, true, firstId);
        await waiting;
        const pane = panes.find(entry => entry.id === `demo:${sessionId}`);
        await selectDemoScene(pane, secondId);
        release();
        await olderOpen;
        return demos.get(`demo:${sessionId}`).demoId;
      } finally { window.fetch = originalFetch; }
    }, {sessionId: name, firstId, secondId});
    assert.equal(selectedAfterStaleOpen, secondId);
    await select.selectOption(firstId);
    await frame.locator('h2').filter({hasText: 'Première démo'}).waitFor();
    const tools = tab.locator('.pane.active .demo-tools');
    const historyButton = tools.locator('.demo-history');
    assert.equal(await tools.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    const historyBounds = await historyButton.boundingBox();
    assert.ok(historyBounds !== null && historyBounds.height >= 44);
    await historyButton.click();
    const historyDialog = tab.locator('#dlg-demo-history');
    await historyDialog.waitFor({state: 'visible'});
    assert.equal(await historyDialog.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    for (let index = 0; index < await historyDialog.locator('button').count(); index += 1) {
      const control = historyDialog.locator('button').nth(index);
      if (await control.isVisible()) {
        const controlBounds = await control.boundingBox();
        assert.ok(controlBounds !== null && controlBounds.height >= 44);
      }
    }
    await tab.keyboard.press('Escape');
    await agentJson('/api/demo-scene/@self/open-named', auth, 'POST', {demo_id: secondId});
    await tab.evaluate(() => refresh());
    await frame.locator('h2').filter({hasText: 'Seconde démo'}).waitFor();
    await tab.locator('.pane.active [data-act="back"]').click();
    await tab.waitForFunction(id => active?.id === id, name);
    await tab.locator('.pane.active [data-act="more"]').click();
    await tab.getByRole('menuitem', {name: ui('paneActions.action.demo')}).click();
    const chooser = tab.locator('#dlg-demo-chooser');
    await chooser.waitFor({state: 'visible'});
    assert.equal(await chooser.locator('[data-demo-id]').count(), 2);
    assert.equal(await chooser.locator(`[data-demo-id="${secondId}"]`).getAttribute('aria-current'), 'true');
    const firstChoice = chooser.locator(`[data-demo-id="${firstId}"]`);
    const secondChoice = chooser.locator(`[data-demo-id="${secondId}"]`);
    assert.equal(await firstChoice.textContent(), labelOf(firstId, secondId));
    assert.ok((await secondChoice.textContent())!.startsWith(labelOf(secondId, firstId)));
    assert.ok((await secondChoice.textContent())!.includes(ui('demoCatalog.chooser.currentMarker')));
    assert.notEqual(await firstChoice.textContent(), await secondChoice.textContent());
    // The Python test pinned two ids sharing their first six characters (it patched uuid4 in the server) so that the
    // labels grew to seven; random ids cannot be made to collide, so the shipped label function gets those rows.
    assert.deepEqual(await tab.evaluate(() => {
      const rows = [{id: `012345a${'a'.repeat(25)}`, title: 'D\u00e9mo statique', version: 1},
        {id: `012345b${'b'.repeat(25)}`, title: 'D\u00e9mo statique', version: 1}];
      return rows.map(row => (window as any).MeshDemoCatalog.choiceLabel(row, rows));
    }), ['D\u00e9mo statique \u00b7 012345a', 'D\u00e9mo statique \u00b7 012345b']);
    const controls = chooser.locator('[data-demo-id], .demo-chooser-cancel');
    for (let index = 0; index < await controls.count(); index += 1) {
      const box = await controls.nth(index).boundingBox();
      assert.ok(box !== null);
      assert.ok(box.height >= 44);
      assert.ok(box.x >= 0 && box.x + box.width <= 390);
    }
    assert.equal(await chooser.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    await firstChoice.click();
    await tab.waitForFunction(id => active?.id === id, `demo:${name}`);
    assert.equal(await select.inputValue(), firstId);
    assert.equal(await frame.locator('h2').textContent(), 'Première démo');
  });

  test('a server-valid astral title keeps the catalog and selector usable', async () => {
    const name = 'demo-unicode-catalog';
    const auth = await shellWithToken(mesh, name);
    const tab = await (await context()).newPage();
    await gotoOk(tab, `${mesh.base}/#${name}`);
    await tab.waitForFunction(id => active?.id === id, name);
    const astralTitle = '\u{1F9EA}'.repeat(61);
    const firstScene = scene(0, 'Astral title scene');
    firstScene.title = astralTitle;
    const firstId = (await agentJson('/api/demo-scene/@self/catalog', auth, 'POST', firstScene)).id as string;
    const secondId = (await agentJson('/api/demo-scene/@self/catalog', auth, 'POST', scene(0, 'Plain title scene'))).id as string;
    await open(auth);
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(id => panes.some(pane => pane.id === id), `demo:${name}`);
    const select = tab.locator('.pane:has(iframe.web:not([hidden])) .demo-switch select');
    assert.equal(await select.isVisible(), true);
    assert.equal(await select.locator('option').count(), 2);
    assert.ok((await select.locator(`option[value="${firstId}"]`).textContent())!.includes(astralTitle));
    await select.selectOption(secondId);
    await tab.frameLocator(FRAME).locator('h2').filter({hasText: 'Plain title scene'}).waitFor();
    assert.equal(await select.inputValue(), secondId);
  });

  /** A session named `name` with a catalog demo of two revisions ("Première", "Deuxième"), open in a page. */
  async function twoRevisions(name: string): Promise<{tab: Page; auth: Auth; demoId: string}> {
    const auth = await shellWithToken(mesh, name);
    const tab = await (await context()).newPage();
    await gotoOk(tab, `${mesh.base}/#${name}`);
    await tab.waitForFunction(id => active?.id === id, name);
    const demoId = (await agentJson('/api/demo-scene/@self/catalog', auth, 'POST', scene(0, 'Première version'))).id as string;
    await agentJson(`/api/demo-scene/@self/selected?demo_id=${demoId}`, auth, 'PUT', scene(1, 'Deuxième version'));
    await open(auth);
    await tab.evaluate(() => refresh());
    return {tab, auth, demoId};
  }

  test('the named demo history previews and restores as a new revision', async () => {
    const name = 'demo-history-ui';
    const {tab, auth, demoId} = await twoRevisions(name);
    await tab.waitForFunction(id => panes.some(pane => pane.id === id), `demo:${name}`);
    const pane = tab.locator('.pane:has(iframe.web:not([hidden]))');
    const frame = tab.frameLocator(FRAME);
    await frame.locator('h2').filter({hasText: 'Deuxième version'}).waitFor();
    const historyButton = pane.locator('.demo-history');
    assert.equal(await historyButton.isVisible(), true);
    await historyButton.click();
    const dialog = tab.locator('#dlg-demo-history');
    await dialog.waitFor({state: 'visible'});
    const revision = (version: number) => dialog.locator('.demo-history-row').filter({hasText: ui('demoCatalog.history.revision', {version})});
    const current = revision(2);
    assert.ok((await current.textContent())!.includes(ui('demoCatalog.history.current')));
    assert.ok((await current.textContent())!.includes(ui('demoCatalog.history.shown')));
    for (let index = 0; index < await dialog.locator('button').count(); index += 1) {
      const button = dialog.locator('button').nth(index);
      if (await button.isVisible()) {
        const bounds = await button.boundingBox();
        assert.ok(bounds !== null && bounds.height >= 44);
      }
    }
    assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    await tab.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});
    assert.equal(await historyButton.evaluate(node => document.activeElement === node), true);

    await historyButton.click();
    await revision(1).getByRole('button', {name: ui('common.show')}).click();
    await frame.locator('h2').filter({hasText: 'Première version'}).waitFor();
    await historyButton.click();
    assert.ok((await revision(1).textContent())!.includes(ui('demoCatalog.history.shown')));
    assert.ok((await revision(2).textContent())!.includes(ui('demoCatalog.history.current')));
    await revision(1).getByRole('button', {name: ui('demoCatalog.history.restore')}).click();
    assert.ok((await dialog.locator('[data-demo-history-confirmation-text]').textContent())!.includes(ui('demoCatalog.history.restoreConfirm', {version: 1})));
    await dialog.getByRole('button', {name: ui('demo.restoreConfirm')}).click();
    await tab.locator(`${FRAME}[src*="/${demoId}/3?"]`).waitFor();
    await frame.locator('h2').filter({hasText: 'Première version'}).waitFor();
    assert.deepEqual(await agentJson(`/api/demo-scene/@self/selected/revisions?demo_id=${demoId}`, auth, 'GET'),
      {demo_id: demoId, format: 'mesh-scene-v0', current: 3, versions: [1, 2, 3]});
    assert.equal((await agentJson(`/api/demo-scene/@self/selected?demo_id=${demoId}`, auth, 'GET')).version, 3);
    // Revision 2 stays readable, unchanged, once revision 3 exists (the frame route serves a pinned revision).
    const pinned = await fetch(`${mesh.base}/demo-scene/${name}/${demoId}/2?created=${await created(name)}`, {headers: {Authorization: `Bearer ${mesh.token()}`}});
    assert.equal(pinned.status, 200);
    assert.ok((await pinned.text()).includes('Deuxième version'));
    const openedAfterSelectionRace = await tab.evaluate(async ({paneId, demoId}) => {
      const originalFetch = window.fetch;
      let release = (): void => undefined;
      let intercepted = (): void => undefined;
      const waiting = new Promise<void>(resolve => { intercepted = resolve; });
      window.fetch = ((url: unknown, ...args: unknown[]) => {
        if (String(url).includes('/selected/revisions?')) {
          return new Promise(resolve => {
            release = () => resolve((originalFetch as any)(url, ...args));
            intercepted();
          });
        }
        return (originalFetch as any)(url, ...args);
      }) as typeof fetch;
      try {
        const pane = panes.find(entry => entry.id === paneId);
        const delayed = openDemoHistory(pane);
        await waiting;
        await selectDemoScene(pane, demoId);
        release();
        await delayed;
        return (document.querySelector('#dlg-demo-history') as HTMLDialogElement).open;
      } finally { window.fetch = originalFetch; }
    }, {paneId: `demo:${name}`, demoId});
    assert.equal(openedAfterSelectionRace, false);
  });

  test('a stale named-demo restore is not retried', async () => {
    const name = 'demo-stale-history-ui';
    const {tab, auth, demoId} = await twoRevisions(name);
    const pane = tab.locator('.pane:has(iframe.web:not([hidden]))');
    await pane.locator('.demo-history').click();
    const dialog = tab.locator('#dlg-demo-history');
    await dialog.waitFor({state: 'visible'});
    await agentJson(`/api/demo-scene/@self/selected?demo_id=${demoId}`, auth, 'PUT', scene(2, 'Troisième version'));
    await dialog.locator('.demo-history-row').filter({hasText: ui('demoCatalog.history.revision', {version: 1})})
      .getByRole('button', {name: ui('demoCatalog.history.restore')}).click();
    await dialog.getByRole('button', {name: ui('demo.restoreConfirm')}).click();
    await tab.locator('#flash').filter({hasText: ui('demo.historyChanged')}).waitFor();
    assert.deepEqual((await agentJson(`/api/demo-scene/@self/selected/revisions?demo_id=${demoId}`, auth, 'GET')).versions, [1, 2, 3]);
  });

  test('a reused session name clears the old demo pane', async () => {
    const name = 'demo-reused-ui';
    const auth = await shellWithToken(mesh, name);
    const tab = await (await context()).newPage();
    await gotoOk(tab, `${mesh.base}/#${name}`);
    await tab.waitForFunction(id => panes.some(pane => pane.id === id), name);
    await agentJson('/api/demo-scene/@self/catalog', auth, 'POST', scene(0, 'Ancienne'));
    await open(auth);
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(id => panes.some(pane => pane.id === id), `demo:${name}`);
    await tab.locator('.pane:has(iframe.web:not([hidden])) .demo-history').click();
    await tab.locator('#dlg-demo-history').waitFor({state: 'visible'});
    const oldCreated = await created(name);
    assert.deepEqual(await request(mesh.socketPath, {op: 'kill', name}), {ok: true});
    await waitFor('the old demo session is reaped', 10000, async () => !(await hostList(mesh)).some(row => row.name === name));
    await ownerPost(mesh, '/api/new', {preset: 'shell', cwd: mesh.home, name});
    assert.notEqual(await created(name), oldCreated);
    await tab.evaluate(() => refresh());
    assert.equal(await tab.evaluate(id => panes.some(pane => pane.id === id), `demo:${name}`), false);
    assert.equal(await tab.evaluate(id => demos.has(id), `demo:${name}`), false);
    assert.equal(await tab.locator('#dlg-demo-history').evaluate((node: HTMLDialogElement) => node.open), false);
  });
});
