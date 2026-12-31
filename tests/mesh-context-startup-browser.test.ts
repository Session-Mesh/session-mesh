// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The ordinary local entry of the Mesh (static/local-entry.js), served by a minimal local fixture:
//   - the ordinary index starts the local mesh explicitly and logout leaves for /login;
//   - a logout already issued before the local mesh is disposed neither navigates nor is replayed;
//   - the inventory cadence: the initial fetch, none before 4000 ms, one at 4000 ms, one per
//     explicit refresh.
// Needs MESH_CHROMIUM (skipped without it; MESH_REQUIRE_BROWSER=1 makes the absence a failure).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {chromium, type Browser} from 'playwright-core';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

const ASSETS = new Set(['index.html', 'style.css', 'themes.css', 'themes.js', 'vendor/xterm.css',
  'vendor/xterm.min.js', 'vendor/addon-fit.min.js',
  'folder-state.js', 'history-state.js', 'session-activity.js', 'demo-catalog.js',
  'pane-actions.js', 'workspace-spec.js', 'terminal-links.js', 'session-ui-links.js', 'shortcuts.js', 'sessions-progress.js', 'app.js',
  'local-entry.js', 'i18n.js', 'i18n/languages.json', 'i18n/en.json',
  'i18n/fr.json', 'i18n/server-messages.json']);

function handle(request: http.IncomingMessage, response: http.ServerResponse): void {
  const pathname = new URL(request.url ?? '/', 'http://fixture').pathname;
  const json = (body: string): void => { response.setHeader('Content-Type', 'application/json'); response.end(body); };
  if (pathname === '/api/sessions') return json(JSON.stringify({mesh: [], external: [], management: {state: 'observed'}}));
  if (pathname === '/api/dirs') return json('[]');
  if (pathname === '/api/logout') { response.end('{}'); return; }
  if (pathname === '/sw.js') { response.setHeader('Content-Type', 'text/javascript'); response.end('/* isolated local fixture */'); return; }
  if (pathname === '/login') { response.setHeader('Content-Type', 'text/html'); response.end('<title>Local login</title>'); return; }
  const name = pathname === '/' ? 'index.html' : pathname.startsWith('/static/') ? pathname.slice(8) : '';
  if (!ASSETS.has(name)) { response.writeHead(404); response.end(); return; }
  response.setHeader('Content-Type', name.endsWith('.html') ? 'text/html; charset=utf-8'
    : name.endsWith('.css') ? 'text/css' : name.endsWith('.json') ? 'application/json' : 'text/javascript');
  response.end(fs.readFileSync(path.join(ROOT, 'static', name)));
}

// app.js and local-entry.js script-scope bindings, read inside page functions.
declare const panes: unknown[];
declare const fontSize: number;
declare const tree: {hidden: boolean};
declare const localMesh: Promise<{dispose(): void; refresh(): Promise<void>}>;
declare function localMeshEffectsAllowed(): boolean;
declare function paneMenuActions(pane: {actionKind: string}): {id: string}[];
declare let inventoryHttpCalls: number;

describe('mesh context startup', {skip}, () => {
  let server: http.Server;
  let origin = '';
  let browser: Browser;

  before(async () => {
    server = http.createServer(handle);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--mute-audio', '--disable-gpu']));
  });
  after(async () => {
    await browser?.close();
    server?.close();
  });

  test('the ordinary index explicitly starts local', async () => {
    const page = await browser.newPage();
    await page.addInitScript(`
localStorage.setItem('mesh.font','18');
localStorage.setItem('mesh.side','410');
localStorage.setItem('mesh.treeHidden','true');
`);
    const requests: string[] = [];
    const errors: string[] = [];
    page.on('request', request => requests.push(request.url()));
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(origin);
    await page.waitForFunction(() => panes.length === 1);
      assert.equal(await page.locator('#transport-status').isVisible(), false, 'the standalone local UI has no adapter status strip');
    assert.equal(await page.evaluate(() => fontSize), 18);
    assert.equal(await page.evaluate(() => tree.hidden), true);
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--side').trim()), '410px');
    assert.equal(requests.filter(url => url.endsWith('/api/sessions')).length, 1);
    await page.locator('#btn-new').waitFor();
    assert.equal(await page.locator('#btn-new').isEnabled(), true);
    await page.locator('#btn-new').click();
    assert.equal(await page.locator('#dlg-new').isVisible(), true);
    await page.locator('#dlg-new [data-close-dialog]').click();
    await page.locator('#dlg-new').waitFor({state: 'hidden'});
    await page.locator('#btn-logout').evaluate(button => (button as HTMLElement).click());
    await page.waitForURL('**/login');
    assert.ok(requests.some(url => url.endsWith('/api/dirs')));
    assert.equal(requests.filter(url => url.endsWith('/api/logout')).length, 1);
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('a disposed local logout does not navigate', {timeout: 30_000}, async () => {
    const page = await browser.newPage();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const logoutRequests: string[] = [];
    await page.route('**/api/logout', async route => {
      logoutRequests.push(route.request().url());
      enter();
      await released;
      await route.fulfill({json: {}});
    });
    await page.goto(origin);
    await page.evaluate(() => localMesh.then(() => undefined));
    const responded = page.waitForResponse('**/api/logout');
    await page.locator('#btn-logout').evaluate(button => (button as HTMLElement).click());
    await Promise.race([entered, new Promise((_, reject) => setTimeout(() => reject(new Error('logout never requested')), 5000))]);
    await page.evaluate(() => localMesh.then(control => control.dispose()));
    release();
    const response = await responded;
    await response.finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(logoutRequests.length, 1, 'an already issued logout is neither undone nor replayed');
    assert.equal(page.url(), origin);
    assert.equal(await page.evaluate(() => localMeshEffectsAllowed()), false);
    // A stopped mesh leaves only "close" in a pane menu (no newtab, no reload).
    for (const kind of ['mesh', 'web', 'board']) {
      const ids = await page.evaluate(actionKind => paneMenuActions({actionKind}).map(action => action.id), kind);
      assert.ok(ids.every(id => id === 'close'), `${kind}: ${ids}`);
    }
    await page.close();
  });

  test('the compiled inventory cadence preserves the local initial and explicit fetches', async () => {
    const local = await browser.newPage();
    await local.clock.install({time: 1_000_000});
    await local.clock.pauseAt(1_001_000);
    await local.addInitScript(`globalThis.inventoryHttpCalls=0;
const actualFetch=globalThis.fetch.bind(globalThis);
globalThis.fetch=(input,...options)=>{if(typeof input==='string'&&new URL(input,location.href).pathname==='/api/sessions')inventoryHttpCalls++;return actualFetch(input,...options);};`);
    await local.goto(origin);
    await local.evaluate(() => localMesh);
    assert.equal(await local.evaluate(() => inventoryHttpCalls), 1);
    await local.clock.runFor(3999);
    assert.equal(await local.evaluate(() => inventoryHttpCalls), 1);
    await local.clock.runFor(1);
    assert.equal(await local.evaluate(() => inventoryHttpCalls), 2);
    await local.evaluate(() => localMesh.then(control => control.refresh()));
    assert.equal(await local.evaluate(() => inventoryHttpCalls), 3);
    await local.close();
  });
});
