// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Acceptance checks for #555 and #702. Direct mode distinguishes assertion failures (1)
// from fixture/runtime errors (2); node --test also discovers the same scenarios.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {chromium, type Locator, type Page} from 'playwright-core';
import {AgentMesh} from './helpers/agent-mail-mesh.ts';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';

declare const restoringWorkspace: boolean;
declare const active: {id: string | null} | null;
declare function pinnedSessions(): Pin[];
declare function renderList(force?: boolean): void;
declare function addPin(agent: string, id: string, label: string, guessed?: boolean, scope?: string): Promise<void>;
declare function requestPins(): Promise<string>;
declare function refresh(): Promise<void>;
declare const pinReorder: {active(): boolean};
declare const clientCatalogue: import('../static/client-presentation.ts').Catalogue | null;

type Pin = {agent: string; id: string; label: string; guessed?: true; scope?: string};
type Fixture = {page: Page; pins: Pin[]; mutations: string[]; activeId: string | null};
const pins: Pin[] = ['Alpha', 'Beta', 'Gamma'].map((name, i) => ({
  agent: 'claude', id: `aaaaaaaa-bbbb-cccc-dddd-${String(i + 1).padStart(12, '0')}`,
  label: `pin ${name}`, ...(i === 2 ? {guessed: true as const} : {}),
}));
const phone = {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true};
const names = (page: Page) => page.locator('.pinned-sessions .name').allTextContents();
const pinRecords = (page: Page) => page.evaluate(() => pinnedSessions().map(({scope, ...pin}) => pin));
const row = (page: Page, name: string) => page.locator('.pinned-sessions .pin-row').filter({has: page.getByText(name, {exact: true})});

async function pinButton(page: Page, name: string): Promise<Locator> {
  const button = row(page, name).locator('.pin-open');
  assert.equal(await button.count(), 1, `expected a session button for ${name}`);
  assert.equal(await button.isVisible(), true);
  return button;
}

async function position(element: Locator, fraction = 0.5): Promise<{x: number; y: number}> {
  // CDP input has no Playwright actionability check. Wait for the drawer's slide
  // transition before sampling coordinates, just as a locator click would do.
  await element.evaluate(async el => {
    const side = el.closest('#side');
    if (side) await Promise.all(side.getAnimations().map(animation => animation.finished.catch(() => {})));
  });
  const box = await element.boundingBox();
  assert.ok(box, 'interaction target is visible');
  return {x: box.x + box.width / 2, y: box.y + box.height * fraction};
}

async function startDrag(page: Page, from: string, to: string, fraction = 0.1): Promise<void> {
  const source = await position(await pinButton(page, from));
  const destination = await position(row(page, to), fraction);
  await page.mouse.move(source.x, source.y);
  await page.mouse.down();
  await page.mouse.move(source.x, source.y - 12, {steps: 3});
  await page.mouse.move(destination.x, destination.y, {steps: 8});
}

async function mouseDrop(page: Page, from: string, to: string, fraction = 0.1): Promise<void> {
  await startDrag(page, from, to, fraction);
  await page.mouse.up();
}

async function touchDrag(page: Page, from: string, to: string, cancel = false): Promise<void> {
  const source = await position(await pinButton(page, from));
  const destination = await position(row(page, to), 0.1);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{...source, id: 1}]});
    assert.equal(await page.evaluate(() => pinReorder.active()), false, 'touch pickup waits for a hold');
    await page.waitForFunction(() => pinReorder.active(), undefined, {timeout: 2000});
    for (let step = 1; step <= 12; step++) {
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{
        x: source.x + (destination.x - source.x) * step / 12,
        y: source.y + (destination.y - source.y) * step / 12, id: 1,
      }]});
    }
    await cdp.send('Input.dispatchTouchEvent', {type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: []});
  } finally { await cdp.detach(); }
}

async function waitOrder(page: Page, expected: string[]): Promise<void> {
  // Wait for redraw frames, then assert: an incorrect order is exit 1, not a Playwright timeout.
  for (let i = 0; i < 30; i++) {
    if (JSON.stringify(await names(page)) === JSON.stringify(expected)) return;
    await page.waitForTimeout(20);
  }
  assert.deepEqual(await names(page), expected);
}

async function unchangedContext(f: Fixture): Promise<void> {
  assert.equal(await f.page.evaluate(() => active?.id ?? null), f.activeId, 'reorder does not activate a conversation');
  assert.deepEqual(f.mutations, [], 'reorder does not mutate sessions, scope or server pins');
}

async function orderWrites(page: Page): Promise<void> {
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Object.assign(window, {pinOrderWrites: []});
    Storage.prototype.setItem = function (key, value) {
      if (key.endsWith('.pinOrder.v1')) (window as unknown as {pinOrderWrites: string[]}).pinOrderWrites.push(value);
      return original.call(this, key, value);
    };
  });
}

async function noOrderWrites(page: Page): Promise<void> {
  assert.deepEqual(await page.evaluate(() => (window as unknown as {pinOrderWrites: string[]}).pinOrderWrites), [],
    'cancelled or unchanged gestures never write an order');
}

async function settledScroll(page: Page): Promise<void> {
  await page.waitForTimeout(80);
  const before = await page.locator('#list').evaluate(el => el.scrollTop);
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#list').evaluate(el => el.scrollTop), before, 'autoscroll stops after the gesture');
}

function liveSession(pin: Pin, id: string, label = pin.label): Record<string, unknown> {
  return {id, kind: 'mesh', name: label, cwd: '/tmp/pin-fixture', cmd: pin.agent, created: 1, state: 'idle',
    agent: {type: pin.agent, session_id: pin.id, status: 'idle'}};
}

async function sessionsFixture(page: Page, sessions: () => unknown[], external: unknown[] = []): Promise<void> {
  // Keep the real server response and replace only its session inventory, as in
  // pins-agents-browser.test.ts; no real user conversation is started or resumed.
  await page.route('**/api/sessions*', async route => {
    const response = await route.fetch();
    const body = await response.json() as {mesh: unknown[]; external: unknown[]};
    body.mesh = sessions();
    body.external = external;
    await route.fulfill({response, json: body});
  });
  await page.evaluate(async () => { await refresh(); renderList(true); });
}

async function run(id: string): Promise<void> {
  const executable = process.env.MESH_CHROMIUM;
  if (!executable) throw new Error('MESH_CHROMIUM is required for acceptance');
  const lab = await AgentMesh.start('pin-order-', []);
  let browser;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(executable, ['--no-sandbox', '--mute-audio']));
    const mobile = checks[id]!.phone === true;
    const context = await browser.newContext({locale: checks[id]!.locale ?? 'en',
      ...(mobile ? phone : {viewport: {width: 1400, height: 900}})});
    const page = await context.newPage();
    page.setDefaultTimeout(READY_TIMEOUT_MS);
    const errors: string[] = [];
    const mutations: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(`${lab.mesh.base}/login?token=${encodeURIComponent(lab.mesh.token())}`);
    await page.waitForFunction(() => typeof restoringWorkspace !== 'undefined' && !restoringWorkspace);
    await page.evaluate(rows => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(rows)), pins);
    await page.reload();
    await page.waitForFunction(() => !restoringWorkspace);
    if (mobile) await page.locator('#btn-menu').click();
    await page.locator('.pinned-sessions .pin-row').first().waitFor();
    await waitOrder(page, pins.map(p => p.label));
    page.on('request', request => {
      if (request.method() !== 'GET' && /\/api\/(pins|organize|new|resume)(?:[/?]|$)/.test(request.url()))
        mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });
    const activeId = await page.evaluate(() => active?.id ?? null);
    await checks[id]!.check({page, pins, mutations, activeId});
    assert.deepEqual(errors, [], 'no application errors');
  } finally { await browser?.close(); await lab.stop(); }
}

async function seed(page: Page, rows: Pin[]): Promise<void> {
  await page.evaluate(value => {
    localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value));
    renderList(true);
  }, rows);
}

async function declaredHistory(page: Page, agent: string): Promise<void> {
  // Stored pins render before the first accepted capability catalogue. New membership needs its declaration.
  await page.waitForFunction(agent => clientCatalogue?.get(agent)?.history?.support === 'supported', agent);
}

async function reloadOrder(page: Page, expected: string[], mobile = false): Promise<void> {
  await page.reload();
  await page.waitForFunction(() => !restoringWorkspace);
  if (mobile && !await page.evaluate(() => document.body.classList.contains('drawer')))
    await page.locator('#btn-menu').click();
  await waitOrder(page, expected);
}

async function prepareEdgeDrag(f: Fixture, expanded: boolean) {
  const {page} = f;
  const many = Array.from({length: 24}, (_, i): Pin => ({agent: 'claude',
    id: `aaaaaaaa-bbbb-cccc-eeee-${String(i).padStart(12, '0')}`, label: `Scroll ${String(i).padStart(2, '0')}`}));
  await sessionsFixture(page, () => [liveSession(many[1]!, 'touch-live')]);
  await seed(page, many);
  const addFolder = page.locator('#list [data-add-folder]');
  if (expanded) {
    assert.ok(await addFolder.isVisible(), 'Mesh starts expanded');
  } else {
    // At the scroll limit the expanded Mesh section can push the last pin
    // above the viewport. Fold only that section, keeping all 24 pins.
    await page.locator('#list .group[data-group="mesh"]').tap();
    await addFolder.waitFor({state: 'detached'});
  }
  await waitOrder(page, many.map(pin => pin.label));
  await unchangedContext(f);
  const cdp = await page.context().newCDPSession(page);
  const send = async (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', points: {x: number; y: number; id?: number}[]) => {
    await cdp.send('Input.dispatchTouchEvent', {type, touchPoints: points.map(p => ({id: 1, ...p}))});
  };
  const edgeDrag = async () => {
    await page.locator('#list').evaluate(el => { el.scrollTop = 0; });
    const start = await position(await pinButton(page, many[0]!.label));
    const list = await page.locator('#list').boundingBox();
    assert.ok(list);
    const lastPin = await row(page, many.at(-1)!.label).boundingBox();
    assert.ok(lastPin && lastPin.y >= list.y + list.height, 'the last pin starts offscreen');
    const end = {x: start.x, y: Math.min(800, list.y + list.height) - 6};
    await send('touchStart', [start]);
    await page.waitForFunction(() => pinReorder.active(), undefined, {timeout: 2000});
    await send('touchMove', [{x: start.x, y: start.y + 16}]);
    await send('touchMove', [end]);
    if (expanded) await page.waitForFunction(() => {
      const list = document.querySelector('#list')!;
      return list.scrollTop >= list.scrollHeight - list.clientHeight - 1;
    });
    else await page.waitForTimeout(300);
    assert.ok(await page.locator('#list').evaluate(el => el.scrollTop) > 30, 'real touch edge hold scrolls the long list');
    return end;
  };
  return {many, cdp, send, edgeDrag};
}

const checks: Record<string, {phone?: boolean; locale?: string; check: (fixture: Fixture) => Promise<void>}> = {
  'CHECK-1': {check: async f => {
    const {page} = f;
    assert.equal(await page.locator('.pin-drag-handle').count(), 0);
    await (await pinButton(page, 'pin Gamma')).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    const focusStyle = await (await pinButton(page, 'pin Gamma')).evaluate(el => {
      const style = getComputedStyle(el), color = document.createElement('span');
      color.style.color = 'var(--fg)'; document.body.append(color);
      const foreground = getComputedStyle(color).color; color.remove();
      return {visible: el.matches(':focus-visible'), style: style.outlineStyle, width: style.outlineWidth,
        outlineColor: style.outlineColor, buttonColor: style.color, foreground};
    });
    await startDrag(page, 'pin Gamma', 'pin Alpha');
    const beforeMarker = await row(page, 'pin Alpha').evaluate(el => getComputedStyle(el, '::after').backgroundColor);
    await page.keyboard.press('Escape'); await page.mouse.up();
    await startDrag(page, 'pin Alpha', 'pin Gamma', 0.9);
    const afterMarker = await row(page, 'pin Gamma').evaluate(el => getComputedStyle(el, '::after').backgroundColor);
    await page.keyboard.press('Escape'); await page.mouse.up();
    assert.deepEqual({focusVisible: focusStyle.visible, outlineStyle: focusStyle.style, outlineWidth: focusStyle.width,
      outlineColor: focusStyle.outlineColor, buttonColor: focusStyle.buttonColor,
      beforeVisible: beforeMarker === focusStyle.foreground,
      afterVisible: afterMarker === focusStyle.foreground},
    {focusVisible: true, outlineStyle: 'solid', outlineWidth: '2px', outlineColor: focusStyle.foreground,
      buttonColor: focusStyle.foreground, beforeVisible: true, afterVisible: true}, 'focus and insertion markers use the visible foreground color');
    await mouseDrop(page, 'pin Gamma', 'pin Alpha');
    assert.equal(await page.evaluate(() => pinReorder.active()), false, 'a drag click tail cannot open the session or start a reorder');
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    assert.deepEqual(await pinRecords(page), [pins[2], pins[0], pins[1]], 'identity and metadata preserved');
    await unchangedContext(f);
    await page.locator('.pinned-sessions [data-group="pins"]').click();
    assert.equal(await page.locator('.pinned-sessions .pin-row').count(), 0);
    await page.locator('.pinned-sessions [data-group="pins"]').click();
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    await reloadOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    await mouseDrop(page, 'pin Gamma', 'pin Beta', 0.9);
    await waitOrder(page, pins.map(p => p.label));
  }},
  'CHECK-2': {phone: true, check: async f => {
    const {page} = f;
    await touchDrag(page, 'pin Gamma', 'pin Alpha');
    assert.equal(await page.evaluate(() => pinReorder.active()), false, 'a touch drag click tail cannot open the session or start a reorder');
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), true);
    assert.equal(await page.locator('.ctx-menu').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await unchangedContext(f);
    await reloadOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta'], true);
    await touchDrag(page, 'pin Beta', 'pin Gamma', true);
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), true);
    await touchDrag(page, 'pin Beta', 'pin Gamma');
    await waitOrder(page, ['pin Beta', 'pin Gamma', 'pin Alpha']);
    await (await pinButton(page, 'pin Gamma')).tap();
    await page.waitForFunction(id => active?.id === id, `h:claude:${pins[2]!.id}`);
    assert.equal(await page.evaluate(() => pinReorder.active()), false, 'a tap opens without pickup');
  }},
  'CHECK-3': {phone: true, locale: 'fr', check: async f => {
    const {page} = f;
    const button = await pinButton(page, 'pin Gamma');
    assert.equal(await button.getAttribute('aria-describedby'), 'pin-reorder-help');
    assert.match(await page.locator('#pin-reorder-help').textContent() ?? '', /Entrée pour ouvrir.*Espace pour saisir/, 'French accessible instructions');
    await button.focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    await page.waitForTimeout(30);
    assert.match(await page.locator('#pin-reorder-status').textContent() ?? '', /déplacé à la position 1 sur 3/, 'French committed position feedback');
    assert.equal(await (await pinButton(page, 'pin Gamma')).evaluate(el => el === document.activeElement), true);
    await unchangedContext(f);
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), true);
    assert.equal(await (await pinButton(page, 'pin Gamma')).evaluate(el => el === document.activeElement), true);
    await page.waitForTimeout(30);
    assert.match(await page.locator('#pin-reorder-status').textContent() ?? '', /Réorganisation annulée/, 'French cancellation feedback');
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Space');
    await reloadOrder(page, ['pin Alpha', 'pin Gamma', 'pin Beta'], true);
    await (await pinButton(page, 'pin Gamma')).focus();
    await page.keyboard.press('Space');
    await page.locator('#btn-menu').click();
    assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), false);
    await seed(page, [pins[0]!, pins[1]!]);
    assert.equal(await page.locator('#btn-menu').evaluate(el => el === document.activeElement), true, 'removal after drawer closure preserves navigation focus');
  }},
  'CHECK-4': {check: async f => {
    const {page} = f;
    await startDrag(page, 'pin Gamma', 'pin Alpha');
    await page.locator('#filter').fill('Alpha');
    await page.mouse.up();
    await page.locator('#filter').fill('');
    await waitOrder(page, pins.map(p => p.label));
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.waitForFunction(() => !restoringWorkspace);
    try {
      await orderWrites(page);
      await (await pinButton(page, 'pin Beta')).focus();
      await other.evaluate(value => localStorage.setItem('mesh.pinOrder.v1', JSON.stringify(value)),
        [pins[2], pins[1], pins[0]].map(p => `${p!.agent}:${p!.id}`));
      await page.waitForFunction(id => pinnedSessions()[0]?.id === id, pins[2]!.id);
      assert.deepEqual(await names(page), pins.map(p => p.label), 'focused DOM still shows the previous order before pickup');
      await page.keyboard.press('Space');
      await page.keyboard.press('ArrowUp');
      assert.equal(await page.evaluate(() => pinReorder.active()), false, 'first pickup refreshes the stale order');
      await noOrderWrites(page);
      await waitOrder(page, ['pin Gamma', 'pin Beta', 'pin Alpha']);
      await (await pinButton(page, 'pin Beta')).focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Enter');
      await waitOrder(page, ['pin Beta', 'pin Gamma', 'pin Alpha']);
      await unchangedContext(f);
      await page.evaluate(() => localStorage.removeItem('mesh.pinOrder.v1'));
      await seed(page, pins);
      await startDrag(page, 'pin Gamma', 'pin Alpha');
      const renamed = pins.map(p => p.id === pins[1]!.id ? {...p, label: 'pin Beta renamed'} : p);
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), renamed);
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => pinReorder.active()), true, 'metadata-only rename preserves the gesture');
      await page.mouse.up();
      await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta renamed']);
      assert.deepEqual(await pinRecords(page), [renamed[2], renamed[0], renamed[1]]);
      await page.evaluate(() => localStorage.removeItem('mesh.pinOrder.v1'));
      await seed(page, pins);
      await page.locator('#filter').fill('pin ');
      await startDrag(page, 'pin Gamma', 'pin Alpha');
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)),
        pins.map(p => p.id === pins[1]!.id ? {...p, label: 'Outside query'} : p));
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => pinReorder.active()), false, 'rename changing filter membership cancels');
      await page.mouse.up();
      await waitOrder(page, ['pin Alpha', 'pin Gamma']);
      await page.locator('#filter').fill('');
      await seed(page, pins);
      await startDrag(page, 'pin Gamma', 'pin Alpha');
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), [pins[1], pins[0], pins[2]]);
      await page.waitForTimeout(100);
      await page.mouse.up();
      await waitOrder(page, ['pin Beta', 'pin Alpha', 'pin Gamma']);
      await seed(page, pins);
      await startDrag(page, 'pin Gamma', 'pin Alpha');
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), [pins[0], pins[2]]);
      await page.waitForTimeout(100);
      await page.mouse.up();
      await waitOrder(page, ['pin Alpha', 'pin Gamma']);
      assert.equal((await pinRecords(page)).some(p => p.id === pins[1]!.id), false);
    } finally { await other.close(); }
    await unchangedContext(f);
  }},
  'CHECK-5': {check: async f => {
    const {page} = f;
    await (await pinButton(page, 'pin Gamma')).focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Tab');
    await waitOrder(page, pins.map(p => p.label));
    assert.equal(await (await pinButton(page, 'pin Gamma')).evaluate(el => el === document.activeElement), false);
    assert.equal(await row(page, 'pin Gamma').locator('[data-unpin-id]').evaluate(el => el === document.activeElement), true, 'Tab reaches Unpin');
    await (await pinButton(page, 'pin Beta')).focus();
    await page.keyboard.press('Space');
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.waitForFunction(() => !restoringWorkspace);
    try {
      const renamed = [{...pins[0]!, label: 'Renamed Alpha'}, ...pins.slice(1)];
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), renamed);
      await page.waitForFunction(() => pinnedSessions()[0]?.label === 'Renamed Alpha');
      await page.keyboard.press('Shift+Tab');
      await page.waitForTimeout(100);
      assert.equal(await page.locator(`.pin-row[data-pin-key="${pins[0]!.agent}:${pins[0]!.id}"] .pin-scope`)
        .evaluate(el => el === document.activeElement), true, 'compatible rename cannot steal the Shift+Tab destination');
      await page.locator('#filter').focus();
      await waitOrder(page, ['Renamed Alpha', 'pin Beta', 'pin Gamma']);
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), pins);
      await waitOrder(page, pins.map(p => p.label));
      await (await pinButton(page, 'pin Beta')).focus();
      await page.keyboard.press('Space');
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), [pins[0], pins[2]]);
      await waitOrder(page, ['pin Alpha', 'pin Gamma']);
      assert.equal(await (await pinButton(page, 'pin Gamma')).evaluate(el => el === document.activeElement), true, 'removed button falls forward');
      await page.keyboard.press('Space');
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), [pins[0]]);
      await waitOrder(page, ['pin Alpha']);
      assert.equal(await (await pinButton(page, 'pin Alpha')).evaluate(el => el === document.activeElement), true, 'last removed button falls backward');
      await page.keyboard.press('Space');
      await other.evaluate(() => localStorage.setItem('mesh.pinnedSessions', '[]'));
      await waitOrder(page, []);
      assert.equal(await page.locator('#filter').evaluate(el => el === document.activeElement), true, 'empty Pinned falls back to search');
      await seed(page, pins);
      await (await pinButton(page, 'pin Beta')).focus();
      await page.keyboard.press('Space');
      await page.locator('#filter').focus();
      await other.evaluate(value => localStorage.setItem('mesh.pinnedSessions', JSON.stringify(value)), [pins[0], pins[2]]);
      await waitOrder(page, ['pin Alpha', 'pin Gamma']);
      assert.equal(await page.locator('#filter').evaluate(el => el === document.activeElement), true, 'deliberate navigation focus is preserved');
    } finally { await other.close(); }
    await unchangedContext(f);
  }},
  'CHECK-6': {check: async f => {
    const {page} = f;
    let working = false;
    await sessionsFixture(page, () => working ? [{...liveSession(pins[0]!, 'working-pin', 'pin Alpha'),
      agent: {type: 'claude', session_id: pins[0]!.id, status: 'busy'}}] : []);
    try {
      await startDrag(page, 'pin Gamma', 'pin Alpha');
      assert.deepEqual(await pinRecords(page), pins, 'preview does not persist');
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await waitOrder(page, pins.map(p => p.label));
      await startDrag(page, 'pin Gamma', 'pin Alpha');
      await page.mouse.move(1100, 700);
      await page.mouse.up();
      await waitOrder(page, pins.map(p => p.label));
      await page.evaluate(() => {
        Storage.prototype.setItem = function () { throw new DOMException('fixture storage full', 'QuotaExceededError'); };
      });
      await startDrag(page, 'pin Gamma', 'pin Alpha');
      working = true;
      await page.evaluate(async () => { await refresh(); renderList(); });
      await page.mouse.up();
      await waitOrder(page, pins.map(p => p.label));
      assert.deepEqual(await pinRecords(page), pins);
      assert.match(await page.locator('#flash').innerText(), /could not save the pin change|storage unavailable/i);
      await (await pinButton(page, 'pin Gamma')).focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('ArrowUp');
      working = false;
      await page.evaluate(async () => { await refresh(); renderList(); });
      await page.keyboard.press('Enter');
      await waitOrder(page, pins.map(p => p.label));
      assert.deepEqual(await pinRecords(page), pins, 'keyboard storage rejection retains the original order');
      assert.match(await page.locator('#flash').innerText(), /could not save the pin change|storage unavailable/i);
      assert.equal(await (await pinButton(page, 'pin Gamma')).evaluate(el => el === document.activeElement), true);
      await unchangedContext(f);
    } finally { await page.unrouteAll({behavior: 'ignoreErrors'}); }
  }},
  'CHECK-7': {check: async f => {
    const {page} = f;
    const hidden = (n: number): Pin => ({agent: 'codex', id: `hidden-conversation-${n}`, label: `Hidden-${n}`});
    const all = [pins[0]!, hidden(1), pins[1]!, hidden(2), pins[2]!];
    await seed(page, all);
    await page.locator('#filter').fill('pin ');
    await waitOrder(page, pins.map(p => p.label));
    await orderWrites(page);
    await mouseDrop(page, 'pin Beta', 'pin Alpha', 0.9);
    assert.deepEqual(await pinRecords(page), all, 'same visible slot cannot move hidden neighbors');
    await (await pinButton(page, 'pin Beta')).focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.deepEqual(await pinRecords(page), all, 'moving away and back retains the complete original order');
    await noOrderWrites(page);
    await mouseDrop(page, 'pin Gamma', 'pin Alpha');
    await page.locator('#filter').fill('');
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'Hidden-1', 'pin Beta', 'Hidden-2']);
    await unchangedContext(f);
    await reloadOrder(page, ['pin Gamma', 'pin Alpha', 'Hidden-1', 'pin Beta', 'Hidden-2']);
  }},
  'CHECK-8': {phone: true, check: async f => {
    const {page} = f;
    const {many, cdp, send, edgeDrag} = await prepareEdgeDrag(f, false);
    const scrollOverLabel = async () => {
      await page.locator('#list').evaluate(el => { el.scrollTop = 0; });
      const scrollStart = await position(row(page, many[2]!.label).locator('.name'));
      await send('touchStart', [scrollStart]);
      for (let i = 1; i <= 8; i++) await send('touchMove', [{x: scrollStart.x, y: scrollStart.y - i * 22}]);
      assert.equal(await page.evaluate(() => pinReorder.active()), false, 'a label swipe never picks up a pin');
      await send('touchEnd', []);
      await page.waitForFunction(() => document.querySelector('#list')!.scrollTop > 40);
    };
    try {
      // Reach an initially offscreen last row through edge autoscrolling alone.
      await edgeDrag();
      let geometry: Record<string, number> | null = null;
      for (let attempt = 0; attempt < 50; attempt++) {
        geometry = await row(page, many.at(-1)!.label).evaluate(el => {
          const box = el.getBoundingClientRect(), list = document.querySelector('#list')!;
          const bounds = list.getBoundingClientRect();
          const ready = box.bottom <= Math.min(innerHeight, bounds.bottom) && box.top >= bounds.top
            && list.scrollTop >= list.scrollHeight - list.clientHeight - 1;
          if (!ready) return {
            scrollTop: list.scrollTop, max: list.scrollHeight - list.clientHeight,
            rowTop: box.top, rowBottom: box.bottom, listTop: bounds.top, listBottom: bounds.bottom,
            viewportTop: 0, viewportBottom: innerHeight,
          };
          // Observe the last move and release before the document handlers change
          // the marker or redraw the rows. No round trip between move and release.
          const trace: Record<string, unknown> = {};
          (window as unknown as {pinDropTrace: typeof trace}).pinDropTrace = trace;
          const events = new AbortController();
          const record = (event: PointerEvent) => {
            if (!event.isPrimary || event.pointerType !== 'touch') return;
            const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest('.pin-row');
            const rows = Array.from(list.querySelectorAll('.pin-row'));
            const rect = hit?.getBoundingClientRect();
            trace[event.type] = {
              x: event.clientX, y: event.clientY, row: hit ? rows.indexOf(hit) : -1,
              midpoint: rect ? rect.top + rect.height / 2 : null,
              remaining: list.scrollHeight - list.clientHeight - list.scrollTop,
              before: rows.findIndex(r => r.classList.contains('pin-drop-before')),
              after: rows.findIndex(r => r.classList.contains('pin-drop-after')),
            };
            if (event.type === 'pointerup') events.abort();
          };
          for (const type of ['pointermove', 'pointerup'] as const) {
            window.addEventListener(type, record, {capture: true, passive: true, signal: events.signal});
          }
          return null;
        });
        if (geometry === null) break;
        await page.waitForTimeout(100);
      }
      assert.equal(geometry, null, `edge autoscroll reached the bottom with the last pin fully visible: ${JSON.stringify(geometry)}`);
      const last = await position(row(page, many.at(-1)!.label), 0.9);
      assert.ok(last.y < 800, 'last target became reachable');
      await send('touchMove', [last]);
      await send('touchEnd', []);
      const ordered = [...many.slice(1), many[0]!];
      try {
        await waitOrder(page, ordered.map(p => p.label));
      } catch (error) {
        const trace = await page.evaluate(() => (window as unknown as {pinDropTrace: unknown}).pinDropTrace)
          .catch(() => null);
        console.error('CHECK-8 drop geometry', {last, trace});
        throw error;
      }
      await settledScroll(page);
      await unchangedContext(f);
      assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), true);
      assert.equal(await page.locator('.ctx-menu').count(), 0);

      await page.evaluate(() => localStorage.removeItem('mesh.pinOrder.v1'));
      await seed(page, many);
      await orderWrites(page);
      for (const interruption of ['second contact', 'cancel', 'lost capture', 'resize']) {
        const end = await edgeDrag();
        if (interruption === 'second contact') {
          await send('touchStart', [end, {x: end.x + 60, y: end.y - 60, id: 2}]);
          await send('touchEnd', []);
        } else if (interruption === 'cancel') await send('touchCancel', []);
        else if (interruption === 'lost capture') {
          // The gesture itself is real touch. Release its actual capture to
          // exercise the browser's native lostpointercapture notification.
          await page.locator('.pin-open[data-dragging]').evaluate(el => {
            for (let id = 1; id < 100; id++) if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
          });
          await send('touchMove', [{x: end.x, y: end.y - 2}]);
          await send('touchEnd', []);
        } else {
          await page.setViewportSize({width: 430, height: 800});
          await send('touchEnd', []);
          assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), false, 'width resize keeps normal drawer dismissal');
          await page.setViewportSize(phone.viewport);
          await page.locator('#btn-menu').click();
        }
        await page.waitForFunction(() => !pinReorder.active(), undefined, {timeout: 2000});
        assert.equal(await page.evaluate(() => pinReorder.active()), false, `${interruption} cancels reorder`);
        await waitOrder(page, many.map(p => p.label));
        await settledScroll(page);
        await noOrderWrites(page);
      }
      // A swipe on the label scrolls the overflowing list without picking up a pin.
      await scrollOverLabel();
      await waitOrder(page, many.map(p => p.label));
      await noOrderWrites(page);
      await page.waitForTimeout(300);
      await page.locator('#list').evaluate(el => { el.scrollTop = 0; });
      const press = await position(row(page, many[1]!.label).locator('.item'));
      await send('touchStart', [press]);
      await page.waitForFunction(() => pinReorder.active(), undefined, {timeout: 2000});
      assert.equal(await page.locator('.ctx-menu').count(), 0, 'a hold picks up the pin without opening its menu');
      await send('touchEnd', []);
      assert.equal(await page.evaluate(() => pinReorder.active()), false, 'release exits reorder mode');
      await waitOrder(page, many.map(p => p.label));
      await noOrderWrites(page);
      await unchangedContext(f);
      // Ordinary drawer dismissal/opening remains usable after drag cancellation.
      // Both Close and the workspace selector are controls. The space between
      // the header buttons remains an ordinary drawer gesture surface.
      const swipeLeft = async (target: Locator) => {
        const swipe = await position(target);
        assert.ok(swipe.x > 65, 'the entire swipe stays inside the viewport');
        assert.equal(await target.evaluate((el, {x, y}) => {
          const hit = document.elementFromPoint(x, y);
          return el.matches('button') ? hit?.closest('button') === el : hit === el;
        }, swipe), true, 'the swipe starts on the intended drawer element');
        await target.evaluate(el => {
          const state = window as unknown as {drawerSwipeHit: boolean};
          state.drawerSwipeHit = false;
          document.addEventListener('pointerdown', event => {
            const hit = event.target as Element;
            state.drawerSwipeHit = el.matches('button') ? hit.closest('button') === el : hit === el;
          }, {capture: true, once: true});
        });
        await send('touchStart', [swipe]);
        assert.equal(await page.evaluate(() => (window as unknown as {drawerSwipeHit: boolean}).drawerSwipeHit),
          true, 'the touch pointerdown reaches the intended drawer element');
        await send('touchMove', [{x: swipe.x - 65, y: swipe.y}]);
        await send('touchEnd', []);
      };
      await swipeLeft(page.locator('#btn-close-sessions'));
      assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), true, 'swiping a button leaves Sessions open');
      await swipeLeft(page.locator('#workspace-menu-button'));
      assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), true, 'swiping the workspace selector leaves Sessions open');
      await swipeLeft(page.locator('#side .side-head'));
      assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), false, 'ordinary drawer swipe closes Sessions');
      await page.locator('#btn-menu').click();
      await page.locator('#list').evaluate(el => { el.scrollTop = 0; });
      await touchDrag(page, many[2]!.label, many[0]!.label);
      const finalOrder = [many[2]!, many[0]!, many[1]!, ...many.slice(3)].map(p => p.label);
      await waitOrder(page, finalOrder);
      await scrollOverLabel();
      await waitOrder(page, finalOrder);
    } finally { await cdp.detach(); await page.unrouteAll({behavior: 'ignoreErrors'}); }
  }},
  'CHECK-8-expanded': {phone: true, check: async f => {
    const {page} = f;
    const {many, cdp, send, edgeDrag} = await prepareEdgeDrag(f, true);
    try {
      const edge = await edgeDrag();
      const target = row(page, many.at(-1)!.label);
      const list = page.locator('#list');
      const {top, bottom, limit} = await list.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return {top: Math.max(0, bounds.top), bottom: Math.min(innerHeight, bounds.bottom), limit: el.scrollTop};
      });
      // The trailing Mesh rows can leave the last pin inside the upper
      // autoscroll band at the bottom. Reverse with the same held finger.
      const band = Math.min(48, (bottom - top) / 4);
      const middle = (top + bottom) / 2;
      assert.ok((await position(target)).y < middle, 'expanded Mesh puts the last pin above the centre');
      await send('touchMove', [{x: edge.x, y: top + band * 0.75}]);
      await page.waitForFunction(y => {
        const last = document.querySelectorAll('#list .pinned-sessions .pin-row');
        const box = last[last.length - 1]!.getBoundingClientRect();
        return box.top + box.height / 2 >= y;
      }, middle);
      await send('touchMove', [{x: edge.x, y: middle}]);
      const drop = await position(target, 0.9);
      assert.ok(drop.y > top + band && drop.y < bottom - band, 'drop point is outside both scroll bands');
      await send('touchMove', [drop]);
      await target.and(page.locator('.pin-drop-after')).waitFor({state: 'visible'});
      assert.ok(await list.evaluate(el => el.scrollTop) < limit, 'the held touch scrolled back from the bottom');
      const box = await target.boundingBox();
      assert.ok(box && box.y >= top && box.y + box.height <= bottom, 'the last pin is fully visible');
      assert.ok(drop.y >= box.y + box.height / 2 && drop.y < box.y + box.height, 'release in the lower half');
      await send('touchEnd', []);
      await waitOrder(page, [...many.slice(1), many[0]!].map(pin => pin.label));
      await settledScroll(page);
      await unchangedContext(f);
      assert.ok(await page.locator('#list [data-add-folder]').isVisible(), 'Mesh stays expanded');
      assert.equal(await page.locator('.ctx-menu').count(), 0);
    } finally { await cdp.detach(); await page.unrouteAll({behavior: 'ignoreErrors'}); }
  }},
  'CHECK-9': {check: async f => {
    const {page} = f;
    await declaredHistory(page, pins[0]!.agent);
    await (await pinButton(page, 'pin Gamma')).focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    assert.equal(await page.evaluate(() => pinReorder.active()), false, 'Enter commits keyboard reorder');
    await page.keyboard.down('Space');
    await (await pinButton(page, 'pin Gamma')).evaluate(el => (el as HTMLElement).click());
    await page.keyboard.up('Space');
    assert.equal(await page.evaluate(() => pinReorder.active()), true, 'click accompanying a Space keydown cannot commit its pickup');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.down('Enter');
    await (await pinButton(page, 'pin Gamma')).evaluate(el => (el as HTMLElement).click());
    await page.keyboard.up('Enter');
    assert.equal(await page.evaluate(() => pinReorder.active()), false, 'click accompanying Enter cannot open the session after committing');
    await waitOrder(page, ['pin Alpha', 'pin Gamma', 'pin Beta']);
    await unchangedContext(f);
    await page.evaluate(() => localStorage.removeItem('mesh.pinOrder.v1'));
    await seed(page, pins);
    await orderWrites(page);
    for (const [label, arrow] of [['pin Alpha', 'ArrowUp'], ['pin Gamma', 'ArrowDown']]) {
      await (await pinButton(page, label!)).focus();
      await page.keyboard.press('Space');
      await page.keyboard.press(arrow!);
      await page.keyboard.press('Enter');
    }
    await mouseDrop(page, 'pin Alpha', 'pin Alpha');
    await page.locator('#filter').fill('Gamma');
    await (await pinButton(page, 'pin Gamma')).focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.locator('#filter').fill('no matching conversation');
    await page.keyboard.press('Space');
    await page.locator('#filter').fill('');
    await waitOrder(page, pins.map(p => p.label));
    await noOrderWrites(page);

    const duplicates = [pins[0]!, {...pins[0]!, agent: 'codex'}, pins[2]!].map(p => ({...p, label: 'Same label'}));
    await seed(page, duplicates);
    await page.locator('.pinned-sessions .pin-open').nth(1).focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    assert.deepEqual(await pinRecords(page), [duplicates[1], duplicates[0], duplicates[2]], 'same-label pins remain separate by agent and conversation');
    await page.evaluate(() => localStorage.removeItem('mesh.pinOrder.v1'));
    await seed(page, pins);
    await mouseDrop(page, 'pin Gamma', 'pin Alpha');
    const added = {...pins[0]!, id: 'aaaaaaaa-bbbb-cccc-dddd-000000000099', label: 'New pin'};
    await page.evaluate(p => addPin(p.agent, p.id, p.label, false, 'device'), added);
    await waitOrder(page, ['New pin', 'pin Gamma', 'pin Alpha', 'pin Beta']);
    await row(page, 'pin Alpha').locator('.pin-remove:not(.pin-scope)').click();
    await waitOrder(page, ['New pin', 'pin Gamma', 'pin Beta']);
    await page.evaluate(p => addPin(p.agent, p.id, p.label, false, 'device'), pins[0]!);
    await waitOrder(page, ['pin Alpha', 'New pin', 'pin Gamma', 'pin Beta']);
    await reloadOrder(page, ['pin Alpha', 'New pin', 'pin Gamma', 'pin Beta']);
    await unchangedContext(f);
  }},
  'CHECK-10': {check: async f => {
    const {page} = f;
    let liveId = 'running-conversation';
    const external = {...liveSession(pins[2]!, 'external-conversation'), kind: 'external',
      host: 'local', tty: '/dev/pts/9', agent: {type: 'claude', session_id: pins[2]!.id, status: 'waiting'}};
    await sessionsFixture(page, () => [liveSession(pins[1]!, liveId, 'Live Beta')], [external]);
    try {
      await waitOrder(page, ['pin Alpha', 'Live Beta', 'pin Gamma']);
      assert.equal(await row(page, 'Live Beta').locator('.item').getAttribute('data-id'), liveId);
      assert.match(await row(page, 'Live Beta').locator('.meta').innerText(), /pin-fixture/);
      assert.doesNotMatch(await row(page, 'Live Beta').locator('.meta').innerText(), /Running|This device only|All devices/);
      assert.equal(await row(page, 'pin Gamma').locator('.item').getAttribute('data-id'), `h:claude:${pins[2]!.id}`);
      assert.equal(await row(page, 'pin Gamma').locator('.dot.wait').count(), 1, 'external activity still appears on the pin');
      const ordinaryOrder = await page.locator('#list .item:not(.pinned-sessions .item)').evaluateAll(rows => rows.map(el => el.getAttribute('data-id')));
      await mouseDrop(page, 'pin Gamma', 'pin Alpha');
      await waitOrder(page, ['pin Gamma', 'pin Alpha', 'Live Beta']);
      await unchangedContext(f);
      await startDrag(page, 'Live Beta', 'pin Gamma');
      liveId = 'resumed-conversation';
      await page.evaluate(() => refresh());
      assert.equal(await page.evaluate(() => pinReorder.active()), true, 'a new live incarnation preserves conversation identity');
      await page.mouse.up();
      await waitOrder(page, ['Live Beta', 'pin Gamma', 'pin Alpha']);
      assert.equal(await row(page, 'Live Beta').locator('.item').getAttribute('data-id'), liveId);
      assert.deepEqual(await pinRecords(page), [pins[1], pins[2], pins[0]], 'live ids never enter persisted pin identities');
      assert.deepEqual(await page.locator('#list .item:not(.pinned-sessions .item)').evaluateAll(rows => rows.map(el => el.getAttribute('data-id'))),
        ordinaryOrder.map(id => id === 'running-conversation' ? liveId : id), 'ordinary session order is unchanged');
      await unchangedContext(f);
    } finally { await page.unrouteAll({behavior: 'ignoreErrors'}); }
  }},
  'CHECK-11': {check: async f => {
    const {page} = f;
    await mouseDrop(page, 'pin Gamma', 'pin Alpha');
    const order = ['pin Gamma', 'pin Alpha', 'pin Beta'];
    await waitOrder(page, order);
    const scope = row(page, 'pin Gamma').locator('.pin-scope');
    const unpin = row(page, 'pin Gamma').locator('[data-unpin-id]');
    const shareBox = await scope.boundingBox(), unpinBox = await unpin.boundingBox();
    assert.ok(shareBox && unpinBox && shareBox.x === unpinBox.x && shareBox.y >= unpinBox.y + unpinBox.height);
    assert.equal(await scope.getAttribute('aria-pressed'), 'false');
    const icon = scope.locator('svg');
    assert.equal(await icon.count(), 1, 'the share control has an icon');
    assert.deepEqual(await icon.locator('path').evaluateAll(paths => paths.map(path => path.getAttribute('d'))),
      ['M20 11a8 8 0 0 0-14-5L3 9M3 3v6h6', 'M4 13a8 8 0 0 0 14 5l3-3M21 21v-6h-6'],
      'the synchronization icon shows two opposing curved arrows');
    assert.equal(await icon.locator('circle').count(), 0, 'the three-node share glyph is gone');
    const shareBackground = () => scope.locator('.pin-share-icon').evaluate(el => getComputedStyle(el).backgroundColor);
    const deviceBackground = await shareBackground();
    await scope.click();
    await page.waitForFunction(id => pinnedSessions().find(pin => pin.id === id)?.scope === 'shared', pins[2]!.id);
    assert.equal(await scope.getAttribute('aria-pressed'), 'true');
    assert.notEqual(await shareBackground(), deviceBackground, 'the share icon is highlighted');
    await page.emulateMedia({forcedColors: 'active'});
    const shareOutline = (button: Locator) => button.locator('.pin-share-icon').evaluate(el => getComputedStyle(el).outlineStyle);
    assert.equal(await shareOutline(scope), 'solid', 'shared scope keeps a visible outline in forced colors');
    assert.equal(await shareOutline(row(page, 'pin Alpha').locator('.pin-scope')), 'none');
    await page.emulateMedia({forcedColors: 'none'});
    await waitOrder(page, order);
    assert.deepEqual((await page.evaluate(() => pinnedSessions())).map(pin => [pin.id, pin.scope]),
      [[pins[2]!.id, 'shared'], [pins[0]!.id, 'device'], [pins[1]!.id, 'device']],
      'scope promotion preserves local order and leaves other pins unchanged');
    await reloadOrder(page, order);
    assert.equal(await row(page, 'pin Gamma').locator('.pin-scope').getAttribute('data-pin-scope'), 'device');
    await row(page, 'pin Gamma').locator('.pin-scope').click();
    await page.waitForFunction(id => pinnedSessions().find(pin => pin.id === id)?.scope === 'device', pins[2]!.id);
    assert.equal(await scope.getAttribute('aria-pressed'), 'false');
    assert.equal(await shareBackground(), deviceBackground);
    await waitOrder(page, order);
  }},
  'CHECK-12': {check: async f => {
    const {page} = f;
    await declaredHistory(page, pins[0]!.agent);
    await row(page, 'pin Alpha').locator('.pin-scope').click();
    await page.waitForFunction(id => pinnedSessions().find(pin => pin.id === id)?.scope === 'shared', pins[0]!.id);
    await mouseDrop(page, 'pin Gamma', 'pin Alpha');
    await waitOrder(page, ['pin Gamma', 'pin Alpha', 'pin Beta']);
    // Another device removes Alpha. This page retains its old rank until it is re-pinned.
    const response = await page.request.post(new URL('/api/pins', page.url()).href,
      {data: {op: 'unpin', agent: pins[0]!.agent, id: pins[0]!.id}});
    assert.equal(response.status(), 200);
    await page.evaluate(async () => { await requestPins(); renderList(true); });
    await waitOrder(page, ['pin Gamma', 'pin Beta']);
    const retained = await page.evaluate(() => localStorage.getItem('mesh.pinOrder.v1'));
    assert.ok(JSON.parse(retained!).includes('claude:' + pins[0]!.id));
    let refusedPosts = 0;
    await page.route('**/api/pins', async route => {
      if (route.request().method() === 'POST') {
        refusedPosts++;
        await route.fulfill({status: 503, json: {error: 'unavailable'}});
      } else await route.continue();
    });
    try {
      await page.evaluate(pin => addPin(pin.agent, pin.id, pin.label), pins[0]!);
      assert.equal(refusedPosts, 1, 'the supported addition reached the actual refused POST');
      assert.deepEqual(await names(page), ['pin Gamma', 'pin Beta'], 'rejected addition leaves membership unchanged');
      assert.equal(await page.evaluate(() => localStorage.getItem('mesh.pinOrder.v1')), retained,
        'rejected addition keeps the retained rank');
    } finally { await page.unrouteAll({behavior: 'ignoreErrors'}); }
    await page.evaluate(pin => addPin(pin.agent, pin.id, pin.label), pins[0]!);
    // No refresh or model-triggered redraw between the accepted operation and this DOM assertion.
    assert.deepEqual(await names(page), ['pin Alpha', 'pin Gamma', 'pin Beta'], 'accepted re-pin immediately appears first');
    assert.deepEqual((await pinRecords(page)).map(pin => pin.id), [pins[0]!.id, pins[2]!.id, pins[1]!.id]);
    assert.equal(JSON.parse((await page.evaluate(() => localStorage.getItem('mesh.pinOrder.v1')))!)
      .includes('claude:' + pins[0]!.id), false);
  }},
  'CHECK-13': {check: async f => {
    const {page} = f;
    await declaredHistory(page, pins[0]!.agent);
    await seed(page, [pins[2]!, pins[1]!]);
    const retained = JSON.stringify([pins[2]!, pins[0]!, pins[1]!].map(pin => pin.agent + ':' + pin.id));
    await page.evaluate(value => {
      localStorage.setItem('mesh.pinOrder.v1', value);
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (name === 'mesh.pinOrder.v1') {
          throw new DOMException('fixture rank storage full', 'QuotaExceededError');
        }
        return original.call(this, name, value);
      };
      renderList(true);
    }, retained);
    await page.evaluate(pin => addPin(pin.agent, pin.id, pin.label), pins[0]!);
    assert.deepEqual(await names(page), ['pin Gamma', 'pin Alpha', 'pin Beta'],
      'accepted membership still renders when rank cleanup cannot be saved');
    assert.equal(await page.evaluate(() => localStorage.getItem('mesh.pinOrder.v1')), retained);
    const response = await page.request.get(new URL('/api/pins', page.url()).href);
    assert.equal(response.status(), 200);
    assert.ok((await response.json()).pins.some((pin: Pin) => pin.id === pins[0]!.id),
      'rank storage failure does not invalidate the accepted shared pin');
  }},
  'CHECK-14': {check: async ({page}) => {
    const first = `h:claude:${pins[0]!.id}`, second = `h:claude:${pins[1]!.id}`, third = `h:claude:${pins[2]!.id}`;
    await (await pinButton(page, 'pin Alpha')).click();
    await page.waitForFunction(id => active?.id === id, first);
    await (await pinButton(page, 'pin Beta')).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(id => active?.id === id, second);
    await (await pinButton(page, 'pin Gamma')).evaluate(el => (el as HTMLElement).click());
    await page.waitForFunction(id => active?.id === id, third);
    assert.equal(await page.evaluate(() => pinReorder.active()), false);
    await waitOrder(page, pins.map(p => p.label));
  }},
  'CHECK-15': {phone: true, check: async f => {
    const {page} = f;
    const other = await page.context().newPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      await other.goto(page.url());
      await other.waitForFunction(() => !restoringWorkspace);
      await page.bringToFront();
      const beta = await pinButton(page, 'pin Beta');
      await beta.focus();
      await other.evaluate(keys => localStorage.setItem('mesh.pinOrder.v1', JSON.stringify(keys)),
        [...pins].reverse().map(pin => `${pin.agent}:${pin.id}`));
      await page.waitForFunction(id => pinnedSessions()[0]?.id === id, pins[2]!.id);
      assert.deepEqual(await names(page), pins.map(pin => pin.label));
      const point = await position(beta);
      await page.evaluate(() => {
        window.addEventListener('pointerdown', event => {
          document.body.dataset.testPointer = String(event.pointerId);
        }, {capture: true, once: true});
        // Chromium may omit the release click after its own hold timeout.
        // Deliver that click explicitly after release to cover both timings.
        window.addEventListener('click', event => {
          if (event.isTrusted && event.pointerType === 'touch') event.stopImmediatePropagation();
        }, {capture: true, once: true});
      });
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{...point, id: 1}]});
      await waitOrder(page, ['pin Gamma', 'pin Beta', 'pin Alpha']);
      assert.equal(await page.evaluate(() => pinReorder.active()), false);
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      const reachedList = await beta.evaluate(el => el.dispatchEvent(new PointerEvent('click', {
        bubbles: true, cancelable: true, detail: 1, pointerType: 'touch',
        pointerId: Number(document.body.dataset.testPointer),
      })));
      assert.equal(reachedList, false, 'a hold that refreshes stale order still consumes its release click');
      await unchangedContext(f);
    } finally { await cdp.detach(); await other.close(); }
  }},
};

const selected = process.argv[2];
if (selected && !process.env.NODE_TEST_CONTEXT) {
  process.once('uncaughtException', error => { console.error(error); process.exit(2); });
  if (!checks[selected]) { console.error(`Unknown acceptance check: ${selected}`); process.exitCode = 2; }
  else try { await run(selected); console.log(`${selected}: PASS`); }
  catch (error) { console.error(error); process.exitCode = error instanceof assert.AssertionError ? 1 : 2; }
} else {
  for (const id of Object.keys(checks)) test(`pin reorder ${id}`, {
    timeout: 60000, skip: !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER,
  }, () => run(id));
}
