// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {buildSync} from 'esbuild';
import {after, afterEach, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {TerminalMesh, skip, withoutSince} from './terminal-browser-lib.ts';
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';

declare const active: any, data: any;
declare const localTerminalSockets: WeakMap<object, WebSocket>;
declare function find(id: string): any;
declare function refresh(): Promise<void>;
declare function rowAuthoritative(row: any): boolean;
declare const policyAdapter: ReturnType<typeof import('./helpers/test-transport.ts').createTestTransport>;
declare function paneMenuActions(pane: any): {id: string; label: string}[];
declare function menuEntries(id: string): {label: string}[];
declare function hasRawScrollRecovery(row: any): boolean;
declare function hasFullscreenScrollRecovery(row: any): boolean;
declare function requestLocal(path: string): Promise<Response>;
declare function pinIdentity(row: any): unknown;
declare function pinnedSessions(): {agent: string; id: string; scope: string}[];
declare global { var __policyData: string[]; }

type State = {agent: string | null; foreground?: boolean | undefined; revision: number;
  metadata: 'valid' | 'missing' | 'null' | 'duplicate' | 'version' | 'replacement'; fakeRaw: boolean;
  history: 'supported' | 'unavailable' | 'unknown'};
let state: State;
const mesh = new TerminalMesh({EIO_BACKEND: 'posix'});
const labels = {menu: 'Fixture restore', mobile: 'Fixture scrolling', replaced: 'Fixture replaced', restored: 'Fixture restored'};
const fake = (raw: boolean, support: State['history'] = 'supported') => ({name: 'fixture-cli', activity: {idle_support: 'observable'}, terminal: {
  newline: 'line-feed', scroll_recovery: {operation: raw ? 'raw-scrollback-on' : 'fullscreen-mouse', text: {
    menu: 'fixture.menu', mobile: 'fixture.mobile', replaced: 'fixture.replaced', restored: 'fixture.restored'}}},
  history: {support, manual_resume: [{literal: 'fixture-cli'}, {literal: 'resume'}, {conversation: true}]}});

function trace(): void {
  window.__policyData = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (bytes) {
    if (bytes instanceof Uint8Array) window.__policyData.push(new TextDecoder().decode(bytes.subarray(4)));
    return send.call(this, bytes);
  };
}
async function open(phone = false): Promise<Page> {
  state = {agent: 'claude', foreground: true, revision: 1, metadata: 'valid', fakeRaw: false, history: 'supported'};
  return mesh.openPage('policy', phone ? {width: 390, height: 800} : {width: 1280, height: 800}, trace, undefined, {
    phone, routes: async page => {
      await page.route('**/static/i18n/en.json*', async route => {
        const response = await route.fetch();
        const catalog = await response.json();
        for (const [key, text] of Object.entries(labels)) catalog[`fixture.${key}`] = text;
        await route.fulfill({response, json: catalog});
      });
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json();
        listing.mesh = listing.mesh.filter((row: any) => row.name === 'policy').map((row: any) => ({...row,
          known_agent: 'codex', agent: state.agent === null ? null : {type: state.agent, foreground: state.foreground,
            status: 'idle', session_id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'}}));
        listing.external = [{id: 't90000', kind: 'external', pid: 90000, tty: '/dev/pts/fixture', host: 'Fixture',
          cwd: mesh.home, cmd: state.agent ?? 'shell', agent: state.agent === null ? null : {type: state.agent,
            status: 'idle', session_id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'}}];
        const catalogue = listing.client_capabilities;
        catalogue.clients.push(fake(state.fakeRaw, state.history));
        if (state.metadata === 'missing') delete listing.client_capabilities;
        if (state.metadata === 'null') listing.client_capabilities = null;
        if (state.metadata === 'duplicate') catalogue.clients.push(fake(false));
        if (state.metadata === 'version') catalogue.version = 2;
        if (state.metadata === 'replacement') catalogue.clients = [];
        listing.test_revision = state.revision;
        await route.fulfill({response, json: listing});
      });
    },
  });
}
async function update(page: Page, change: Partial<State>): Promise<void> {
  await page.evaluate(() => { window.__policyData = []; });
  Object.assign(state, change); state.revision++;
  await page.evaluate(() => refresh());
  await page.waitForFunction(revision => data.test_revision === revision, state.revision);
  assert.deepEqual(await page.evaluate(() => window.__policyData), [], 'catalogue replacement emits no input');
}
async function typed(page: Page, expected: string, phone = false): Promise<void> {
  await page.waitForFunction(() => active.inputAck?.state === 'ready' && !active.inputAck.pendingBytes);
  await page.evaluate(() => { window.__policyData = []; active.term.focus(); });
  if (phone) await page.locator('#keys [data-k="nl"]').tap();
  else await page.keyboard.press('Shift+Enter');
  await page.waitForFunction(() => window.__policyData.length > 0);
  assert.equal(await page.evaluate(() => window.__policyData.join('')), expected, 'actual user shortcut bytes');
}

describe('declared client presentation in a real terminal page', {skip}, () => {
  before(async () => { await mesh.start(); await mesh.newShell('policy'); });
  afterEach(() => mesh.closePages());
  after(() => mesh.stop());

  test('an independent history declaration controls new offers while saved pins remain readable without metadata', async () => {
    const page = await open();
    const sid = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    await update(page, {agent: 'fixture-cli'});
    await page.waitForFunction(() => rowAuthoritative(find('policy')));
    assert.deepEqual(await page.evaluate(() => pinIdentity(find('policy'))), {agent: 'fixture-cli', id: sid, guessed: false});
    await page.locator('#list .item[data-id="policy"]').click({button: 'right'});
    await page.getByRole('menuitem', {name: 'This device only', exact: true}).click();
    await page.waitForFunction(() => pinnedSessions().some(pin => pin.agent === 'fixture-cli' && pin.scope === 'device'));
    const saved = await page.evaluate(() => pinnedSessions());
    for (const history of ['unavailable', 'unknown'] as const) {
      await update(page, {history});
      assert.equal(await page.evaluate(() => pinIdentity(find('policy'))), null);
      assert.deepEqual(await page.evaluate(() => pinnedSessions()), saved, 'capability changes never erase saved pins');
    }
    await update(page, {agent: null, metadata: 'missing'});
    assert.deepEqual(await page.evaluate(() => pinnedSessions()), saved);
    const detailPath = `/api/history/fixture-cli/${sid}`;
    const requests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/history/')) requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });
    await page.route(`**${detailPath}`, route => route.fulfill({json: {
      agent: 'fixture-cli', id: sid, cwd: '/fixture project', title: 'Saved fixture conversation',
      tin: 0, tcr: 0, tcw: 0, resumable: false, deletable: false,
    }}));
    const row = page.locator('.pinned-sessions .item');
    await row.click();
    const card = page.locator('.detail .card.hist');
    await card.getByRole('heading', {name: 'Saved fixture conversation', exact: true}).waitFor();
    assert.equal(await card.locator('[data-hact="copy"]').count(), 0, 'missing metadata does not invent a copied command');
    assert.equal(await card.locator('[data-hact="resume"], [data-hact="delete"]').count(), 0, 'detail refusals remain authoritative');
    assert.deepEqual(requests, [`GET ${detailPath}`], 'reading a saved pin never launches a client');
    await update(page, {metadata: 'valid', history: 'supported'});
    await row.click();
    assert.equal(await card.locator('[data-hact="copy"]').getAttribute('data-cmd'),
      `cd '/fixture project' && fixture-cli resume ${sid}`);
    assert.equal(await card.locator('[data-hact="resume"], [data-hact="delete"]').count(), 0);
    assert.deepEqual(requests, [`GET ${detailPath}`], 'the declared copy template grants no resume or delete authority');
    assert.deepEqual(await page.evaluate(() => window.__policyData), [], 'history metadata and navigation emit no PTY input');
  });

  test('all eight declarations and independent extension keep newline, recovery labels and idle offers', async () => {
    const page = await open();
    const matrix = [
      ['claude', null, null, true],
      ['codex', 'Enable Codex scrollback', 'Raw scrollback requested from Codex', true],
      ['opencode', 'Restore OpenCode full-screen scrolling', 'OpenCode fullscreen scrolling restored', true],
      ['agy', 'Restore Antigravity full-screen scrolling', 'Antigravity fullscreen scrolling restored', false],
      ['copilot', 'Restore Copilot full-screen scrolling', 'Copilot fullscreen scrolling restored', false],
      ['gemini', null, null, false],
      ['pi', 'Restore Pi full-screen scrolling', 'Pi fullscreen scrolling restored', false],
      ['vibe', null, null, false],
      ['fixture-cli', labels.menu, labels.restored, true],
    ] as const;
    for (const [agent, menu, result, idle] of matrix) {
      await update(page, {agent, foreground: true});
      assert.deepEqual(await page.evaluate(() => ({raw: hasRawScrollRecovery(find('policy')),
        fullscreen: hasFullscreenScrollRecovery(find('policy'))})),
      {raw: agent === 'codex', fullscreen: ['opencode', 'agy', 'copilot', 'pi', 'fixture-cli'].includes(agent)});
      assert.equal(await page.evaluate(() => active.newlineSeq()), agent === 'codex' || agent === 'fixture-cli' ? '\n' : '\x1b\r');
      await typed(page, agent === 'codex' || agent === 'fixture-cli' ? '\n' : '\x1b\r');
      for (const foreground of [false, undefined]) {
        await update(page, {foreground});
        await typed(page, agent === 'codex' || agent === 'fixture-cli' ? '\n' : '\x1b\r');
      }
      await update(page, {foreground: true});

      await page.waitForFunction(() => rowAuthoritative(find('policy')));
      const shown = await page.evaluate(() => ({raw: paneMenuActions(active).find(action => action.id === 'raw')?.label,
        menus: menuEntries('policy').map(action => action.label),
        mobileRaw: document.querySelector('#mobile-raw-scrollback')!.textContent,
        mobileFullscreen: document.querySelector('#mobile-pi-scroll')!.textContent}));
      if (agent === 'codex') {
        assert.equal(shown.raw, menu); assert.equal(shown.mobileRaw, menu);
      } else if (menu) {
        assert.ok(shown.menus.includes(menu), `resolved menu for ${agent}: ${JSON.stringify(shown.menus)}`);
        assert.equal(shown.mobileFullscreen, agent === 'fixture-cli' ? labels.mobile : menu);
        await page.evaluate(() => new Promise<void>(resolve => active.term.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l', resolve)));
        await page.evaluate(() => { window.__policyData = []; });
        await page.locator('#list .item[data-id="policy"]').click({button: 'right'});
        await page.getByRole('menuitem', {name: menu, exact: true}).click();
        await page.waitForFunction(() => active.term.modes.mouseTrackingMode !== 'none');
        assert.equal(await page.locator('#flash').textContent(), result);
        assert.deepEqual(await page.evaluate(() => window.__policyData), [], 'fullscreen restoration sends no PTY input');
        await page.evaluate(() => active.restorePiFullscreenScroll(find('policy').created + 1));
        assert.equal(await page.locator('#flash').textContent(), agent === 'fixture-cli' ? labels.replaced
          : `${agent === 'agy' ? 'Antigravity' : agent === 'opencode' ? 'OpenCode' : agent === 'copilot' ? 'Copilot' : 'Pi'} session replaced: open its actions again`);
      }
      // Exercise the real external-session detail renderer without adopting a process.
      await page.evaluate(() => active.renderDetail(find('t90000')));
      assert.equal(await page.locator('.pane.active [data-adopt="when-idle"]').count(), idle ? 1 : 0);
    }
  });

  test('background/unknown parity, malformed replacement, and config never supplies terminal authority', async () => {
    const page = await open();
    for (const foreground of [true, false, undefined]) {
      await update(page, {agent: 'codex', foreground});
      assert.equal(await page.evaluate(() => active.newlineSeq()), '\n');
      assert.equal(await page.evaluate(() => hasRawScrollRecovery(find('policy'))), foreground === true);
      await typed(page, '\n');
    }
    for (const agent of ['unknown-client', null]) {
      await update(page, {agent, foreground: true}); await typed(page, '\x1b\r');
      assert.equal(await page.evaluate(() => hasRawScrollRecovery(find('policy'))), false);
    }
    for (const metadata of ['missing', 'null', 'duplicate', 'version', 'replacement'] as const) {
      await update(page, {agent: 'codex', foreground: true, metadata});
      assert.equal(await page.evaluate(() => active.newlineSeq()), '\x1b\r');
      assert.equal(await page.evaluate(() => hasRawScrollRecovery(find('policy'))), false);
      assert.equal(await page.evaluate(() => hasFullscreenScrollRecovery(find('policy'))), false);
      assert.equal(await page.locator('#mobile-raw-scrollback').evaluate((element: HTMLButtonElement) => element.hidden), true);
      assert.equal(await page.locator('#mobile-pi-scroll').evaluate((element: HTMLButtonElement) => element.hidden), true);
      await page.evaluate(async () => { const response = await requestLocal('/api/config'); await response.json(); });
      assert.equal(await page.evaluate(() => hasRawScrollRecovery(find('policy'))), false, 'valid config cannot resurrect invalid inventory metadata');
      await typed(page, '\x1b\r');
    }
    await update(page, {metadata: 'valid'});
    assert.equal(await page.evaluate(() => active.newlineSeq()), '\n', 'later valid inventory replaces the disabled catalogue');
  });

  test('phone newline and raw recovery use declared labels and existing user input path', async () => {
    const page = await open(true);
    for (const agent of ['codex', 'fixture-cli']) {
      await update(page, {agent, foreground: false, fakeRaw: true});
      await typed(page, '\n', true);
      assert.equal(await page.evaluate(() => hasRawScrollRecovery(find('policy'))), false);
      await update(page, {foreground: true});
      await openMobileActions(page, true);
      assert.equal(await page.locator('#mobile-raw-scrollback').textContent(), agent === 'codex' ? 'Enable Codex scrollback' : labels.mobile);
      await page.evaluate(() => { window.__policyData = []; });
      await page.locator('#mobile-raw-scrollback').tap();
      await page.waitForFunction(() => window.__policyData.includes('/raw on\r'));
      assert.equal(await page.locator('#flash').textContent(), agent === 'codex' ? 'Raw scrollback requested from Codex' : labels.restored);
    }
    for (const agent of ['claude', 'opencode', 'agy', 'copilot', 'gemini', 'pi', 'vibe', 'unknown-client', null]) {
      await update(page, {agent, foreground: false}); await typed(page, '\x1b\r', true);
    }
    await update(page, {agent: 'codex', metadata: 'version'}); await typed(page, '\x1b\r', true);
  });
  test('valid declared metadata cannot enable input through an output-only custom transport', async () => {
    const helper = buildSync({entryPoints: ['tests/helpers/test-transport.ts'], bundle: true, write: false,
      format: 'iife', globalName: 'MeshTestTransport', target: 'es2022'}).outputFiles[0]!.text;
    const listing = {mesh: [{id: 'remote', name: 'remote', kind: 'mesh', created: 1234,
      cwd: '/fixture', agent: {type: 'fixture-cli', foreground: true}}], external: [], home: '/fixture',
      management: {state: 'observed'}, client_capabilities: {version: 1, clients: [fake(true)]}};
    const entry = helper + `
      const json = value => new Response(JSON.stringify(value), {headers: {'Content-Type': 'application/json'}});
      globalThis.policyAdapter = MeshTestTransport.createTestTransport({terminalMode: 'output-only', routes: {
        '/api/sessions': () => json(${JSON.stringify(listing)}), '/api/history': () => json({sessions: []})
      }});
      MeshUI.start({transport: policyAdapter.transport, storagePrefix: 'fixture-output-only'});
    `;
    const page = await mesh.signIn({width: 1280, height: 800}, undefined, undefined, {routes: async page => {
      await page.route('**/static/local-entry.js*', route => route.fulfill({contentType: 'text/javascript', body: entry}));
    }});
    await page.locator('#list .item[data-id="remote"]').click();
    await page.waitForFunction(() => policyAdapter.terminals.length === 1);
    await page.evaluate(() => {
      const terminal = policyAdapter.terminals[0]!;
      terminal.open(); terminal.frame(JSON.stringify({t: 'bound', name: 'remote', created: 1234}));
    });
    await page.waitForFunction(() => active.conn?.terminal?.state === 'open');
    assert.equal(await page.evaluate(() => active.newlineSeq()), '\n', 'metadata is present, transport authority remains separate');
    assert.equal(await page.evaluate(() => paneMenuActions(active).some(action => action.id === 'raw')), false);
    await page.evaluate(() => active.term.focus());
    await page.keyboard.press('Shift+Enter');
    await page.evaluate(() => active.enableCodexRawScrollback());
    assert.deepEqual(await page.evaluate(() => policyAdapter.terminals[0]!.sent), [], 'output-only transport receives neither newline nor recovery input');
  });

});
