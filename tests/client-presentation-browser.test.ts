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
declare const newAccountsReady: boolean;
declare const store: {set(key: string, value: unknown): void};
declare function retryAccounts(): Promise<void>;
declare const resumingHistory: Set<string>;
declare global { var __policyData: string[]; }

type State = {agent: string | null; foreground?: boolean | undefined; revision: number;
  metadata: 'valid' | 'missing' | 'null' | 'duplicate' | 'version' | 'replacement'; fakeRaw: boolean;
  history: 'supported' | 'unavailable' | 'unknown'; accountMode: 'configuration' | 'prepared' | 'receipt'; notice?: string};
let state: State;
const mesh = new TerminalMesh({EIO_BACKEND: 'posix'});
const labels = {menu: 'Fixture restore', mobile: 'Fixture scrolling', replaced: 'Fixture replaced', restored: 'Fixture restored', notice: 'Fixture startup notice'};
const fake = (raw: boolean, support: State['history'] = 'supported', mode: State['accountMode'] = 'configuration') => ({name: 'fixture-cli', activity: {idle_support: 'observable'}, terminal: {
  newline: 'line-feed', scroll_recovery: {operation: raw ? 'raw-scrollback-on' : 'fullscreen-mouse', text: {
    menu: 'fixture.menu', mobile: 'fixture.mobile', replaced: 'fixture.replaced', restored: 'fixture.restored'}}},
  history: {support, manual_resume: [{literal: 'fixture-cli'}, {literal: 'resume'}, {conversation: true}]},
  observation: {notices: [{code: 'fixture-startup-unavailable', message_key: 'fixture.notice'}]},
  presets: ['fixture-cli', 'fixture-cli-alternate'],
  account: {profile_policy: {mode, backend: 'fixture-v2', label: 'Fixture display'}, managed_launch: true}});

function trace(): void {
  window.__policyData = [];
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (bytes) {
    if (bytes instanceof Uint8Array) window.__policyData.push(new TextDecoder().decode(bytes.subarray(4)));
    return send.call(this, bytes);
  };
}
async function open(phone = false): Promise<Page> {
  state = {agent: 'claude', foreground: true, revision: 1, metadata: 'valid', fakeRaw: false, history: 'supported', accountMode: 'configuration'};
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
          known_agent: 'codex', notice: state.notice, agent: state.agent === null ? null : {type: state.agent, foreground: state.foreground,
            status: 'idle', session_id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'}}));
        listing.external = [{id: 't90000', kind: 'external', pid: 90000, tty: '/dev/pts/fixture', host: 'Fixture',
          cwd: mesh.home, cmd: state.agent ?? 'shell', agent: state.agent === null ? null : {type: state.agent,
            status: 'idle', session_id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'}}];
        const catalogue = listing.client_capabilities;
        catalogue.clients.push(fake(state.fakeRaw, state.history, state.accountMode));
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
  if (phone) {
    if (await page.locator('#line-keys').getAttribute('aria-expanded') !== 'true') await page.locator('#line-keys').tap();
    await page.locator('#keys [data-k="nl"]').tap();
  }
  else await page.keyboard.press('Shift+Enter');
  await page.waitForFunction(() => window.__policyData.length > 0);
  assert.equal(await page.evaluate(() => window.__policyData.join('')), expected, 'actual user shortcut bytes');
}

describe('declared client presentation in a real terminal page', {skip}, () => {
  before(async () => { await mesh.start(); await mesh.newShell('policy'); });
  afterEach(() => mesh.closePages());
  after(() => mesh.stop());

  test('startup notice ownership resolves without a discovered agent and missing metadata stays explicit', async () => {
    const page = await open();
    const hasNotice = async (text: string) => {
      await page.waitForFunction(text => document.querySelector('#list .item[data-id="policy"]')?.textContent?.includes(text), text);
      assert.equal(await page.evaluate(() => find('policy').agent ?? null), null);
      assert.deepEqual(await page.evaluate(() => window.__policyData), [], 'an explanation grants no input authority');
    };
    await update(page, {agent: null, foreground: undefined, notice: 'fixture-startup-unavailable'});
    await hasNotice(labels.notice);
    const fallback = 'Client notice explanation is unavailable. Refresh to reload client information.';
    for (const metadata of ['missing', 'null', 'duplicate', 'version', 'replacement'] as const) {
      await update(page, {metadata}); await hasNotice(fallback);
    }
    await update(page, {metadata: 'valid'}); await hasNotice(labels.notice);
    await update(page, {notice: 'unknown-startup-notice'}); await hasNotice(fallback);
    await update(page, {notice: 'opencode-unsupported'});
    await hasNotice('This OpenCode version is not supported by session-mesh (1.x and 2.x are): launched without messaging or state tracking');
    await update(page, {notice: 'opencode-unreadable'});
    await hasNotice('OpenCode was not found or its version could not be read: launched without messaging or state tracking');
  });

  test('dialog account declarations select independent aliases and canonical managed offers without changing live policy', async () => {
    const page = await open();
    await update(page, {agent: 'fixture-cli'});
    const badge = page.locator('#list .item[data-id="policy"] .account-badge');
    assert.equal(await badge.textContent(), 'Mesh default');
    const posts: Record<string, unknown>[] = [];
    await page.route('**/api/new', async route => {
      posts.push(route.request().postDataJSON());
      await route.fulfill({status: 409, body: 'fixture refusal'});
    });
    let metadata = true;
    const offer = {backend: 'fixture-v2', id: `p-${'a'.repeat(16)}`, context_revision: 'b'.repeat(64),
      label: 'Managed fixture', managed: true, enabled: true};
    await page.route('**/api/config', async route => {
      const response = await route.fetch();
      const config = await response.json();
      const declaration = fake(false, 'supported', 'receipt');
      declaration.terminal.newline = 'ordinary';
      config.client_capabilities = metadata ? {version: 1, clients: [declaration]} : null;
      config.accounts = [{id: 'work', label: 'Generic', 'fixture-cli': true,
        backend_labels: {'fixture-v2': 'Declared backend label', 'fixture-cli': 'Wrong backend'}}];
      config.managed_profile_offers = [offer, {...offer, id: `p-${'c'.repeat(16)}`, backend: 'wrong-backend'}];
      await route.fulfill({response, json: config});
    });
    // Independent extension preset: exercise the existing dialog without advertising a native ninth backend.
    await page.locator('#form-new input[name=preset][value=claude]').evaluate(input => { (input as HTMLInputElement).value = 'fixture-cli'; });
    await page.evaluate(() => { store.set('preset', 'fixture-cli'); store.set('account', ''); });
    await page.locator('#btn-new').click();
    await page.waitForFunction(() => newAccountsReady);
    const form = page.locator('#form-new'), account = form.locator('select[name=account]');
    await account.selectOption('work');
    assert.equal(await account.locator('option:checked').textContent(), 'Declared backend label');
    const submit = async () => {
      await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/api/new'),
        form.locator('button[value=ok]').click()]);
    };
    await submit();
    assert.equal(posts[0]?.account, 'work');
    assert.equal(posts[0]?.preset, 'fixture-cli');
    assert.equal(await account.locator('option[value^="managed:"]').count(), 1, 'only a declared backend offer is available');
    await account.selectOption(`managed:fixture-v2:${offer.id}`);
    await submit();
    assert.deepEqual(posts[1]?.managed_profile, {backend: offer.backend, id: offer.id, context_revision: offer.context_revision});
    assert.equal(Object.hasOwn(posts[1]!, 'account'), false);
    assert.equal(Object.hasOwn(posts[1]!, 'options'), false);
    assert.equal(Object.hasOwn(posts[1]!, 'command'), false);
    metadata = false;
    await page.evaluate(() => retryAccounts());
    assert.equal(await account.inputValue(), `managed:fixture-v2:${offer.id}`, 'unknown metadata retains the explicit reference');
    assert.equal(await account.locator('option:checked').evaluate(option => (option as HTMLOptionElement).disabled), true);
    await form.locator('button[value=ok]').click();
    await page.locator('#new-err').filter({hasText: 'Managed profile unavailable or changed'}).waitFor();
    assert.equal(posts.length, 2, 'missing declarations never silently launch the default account');
    assert.equal(await page.evaluate(() => active.newlineSeq()), '\n', 'config policy never replaces live terminal metadata');
    assert.equal(await badge.textContent(), 'Mesh default', 'config policy never replaces live account presentation');
  });

  test('prepared defaults use live declaration policy while selected or remembered aliases still await config', async () => {
    const page = await open();
    await update(page, {agent: 'fixture-cli', accountMode: 'prepared'});
    const badge = page.locator('#list .item[data-id="policy"] .account-badge');
    // Inventory acceptance precedes the frame-batched sidebar render.
    await badge.waitFor({state: 'detached'});
    assert.equal(await badge.count(), 0);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/config', async route => { await held; await route.fulfill({json: {accounts: [], client_capabilities: null}}); });
    const posts: unknown[] = [];
    await page.route('**/api/new', async route => { posts.push(route.request().postDataJSON()); await route.fulfill({status: 409, body: 'fixture refusal'}); });
    try {
      await page.locator('#form-new input[name=preset][value=claude]').evaluate(input => { (input as HTMLInputElement).value = 'fixture-cli'; });
      await page.evaluate(() => { store.set('preset', 'fixture-cli'); store.set('account', ''); });
      await page.locator('#btn-new').click();
      assert.equal(await page.evaluate(() => newAccountsReady), false);
      await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/api/new'),
        page.locator('#form-new button[value=ok]').click()]);
      assert.equal(posts.length, 1, 'a prepared default needs no alias discovery');
      await page.locator('#form-new [data-close-dialog]').click();
      await page.evaluate(() => store.set('account', 'remembered-work'));
      await page.locator('#btn-new').click();
      await page.locator('#form-new button[value=ok]').click();
      await page.locator('#new-err').filter({hasText: 'Loading'}).waitFor();
      assert.equal(posts.length, 1, 'remembered aliases retain the loading guard');
    } finally { release(); }
  });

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
    // A focused sidebar row intentionally keeps its DOM identity until focus leaves.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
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
    const address = `h:fixture-cli:${sid}`;
    await page.waitForFunction(expected => document.querySelector<HTMLElement>('.pinned-sessions .item')?.dataset.id === expected, address);
    assert.equal(await row.getAttribute('data-id'), address, 'the rendered pin no longer targets the live session');
    await Promise.all([page.waitForRequest(request => new URL(request.url()).pathname === detailPath && request.method() === 'GET'), row.click()]);
    const card = page.locator('.detail .card.hist');
    await card.getByRole('heading', {name: 'Saved fixture conversation', exact: true}).waitFor();
    assert.equal(await card.locator('[data-hact="copy"]').count(), 0, 'missing metadata does not invent a copied command');
    assert.equal(await card.locator('[data-hact="resume"], [data-hact="delete"]').count(), 0, 'detail refusals remain authoritative');
    assert.deepEqual(requests, [`GET ${detailPath}`], 'reading a saved pin never launches a client');
    await update(page, {metadata: 'valid', history: 'supported'});
    assert.equal(await card.locator('[data-hact="copy"]').count(), 1, 'accepted metadata refreshes the cached card without a reselect');
    assert.equal(await card.locator('[data-hact="copy"]').getAttribute('data-cmd'),
      `cd '/fixture project' && fixture-cli resume ${sid}`);
    assert.equal(await card.locator('[data-hact="resume"], [data-hact="delete"]').count(), 0);
    assert.deepEqual(requests, [`GET ${detailPath}`], 'the declared copy template grants no resume or delete authority');
    await card.evaluate(card => card.setAttribute('data-cached-marker', 'unchanged'));
    await update(page, {});
    assert.equal(await card.getAttribute('data-cached-marker'), 'unchanged', 'equivalent cloned catalogue does not redraw the cached card');
    await update(page, {metadata: 'duplicate'});
    assert.equal(await card.locator('[data-hact="copy"]').count(), 0, 'malformed metadata removes the cached card copy offer without a reselect');
    assert.equal(await card.locator('[data-hact="resume"], [data-hact="delete"]').count(), 0);
    assert.deepEqual(requests, [`GET ${detailPath}`], 'rerendering cached details does not fetch or authorize another operation');
    for (const metadata of ['valid', 'missing', 'valid', 'null', 'valid', 'version', 'valid', 'replacement', 'valid'] as const) {
      await update(page, {metadata});
      assert.equal(await card.locator('[data-hact="copy"]').count(), metadata === 'valid' ? 1 : 0,
        `${metadata} refreshes the already open card without navigation`);
    }
    assert.deepEqual(requests, [`GET ${detailPath}`], 'automatic declaration refresh uses only cached details');
    assert.deepEqual(await page.evaluate(() => window.__policyData), [], 'history metadata and navigation emit no PTY input');
  });

  test('cached history refresh preserves account selection and pending Resume without fetching or submitting', async () => {
    const page = await open();
    await update(page, {agent: null});
    const sid = 'ffffffff-ffff-ffff-ffff-ffffffffffff', address = `h:fixture-cli:${sid}`;
    const detailPath = `/api/history/fixture-cli/${sid}`;
    const requests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/history/')) requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });
    await page.route(`**${detailPath}`, route => route.fulfill({json: {
      agent: 'fixture-cli', id: sid, cwd: '/fixture', title: 'Cached account choice', tin: 0, tcr: 0, tcw: 0,
      resumable: true, deletable: false, accounts: [{id: 'work', label: 'Work'}, {id: 'other', label: 'Other'}],
    }}));
    await page.evaluate(address => active.show(address), address);
    const card = page.locator('.detail .card.hist');
    await card.getByRole('heading', {name: 'Cached account choice', exact: true}).waitFor();
    await card.locator('[data-hist-account]').selectOption('other');
    // A pending operation is fixture state; setting it dispatches no operation or input.
    await page.evaluate(key => { resumingHistory.add(key); active.renderHist(); }, address);
    const resume = card.locator('[data-hact="resume"]');
    assert.equal(await resume.isDisabled(), true);
    for (const metadata of ['missing', 'valid', 'duplicate', 'valid'] as const) {
      await update(page, {metadata});
      assert.equal(await card.locator('[data-hist-account]').inputValue(), 'other');
      assert.equal(await resume.isDisabled(), true, 'metadata never clears the pending Resume guard');
    }
    assert.deepEqual(requests, [`GET ${detailPath}`], 'metadata refresh neither refetches nor submits a resume');
    assert.deepEqual(await page.evaluate(() => window.__policyData), []);
    await page.evaluate(key => resumingHistory.delete(key), address);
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
