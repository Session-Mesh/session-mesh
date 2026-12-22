// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The phone's line, Enter pressed before the session list has named the pane's session (sendLine in
// static/app.js, static/held-line.ts). The line waits for a listing, read-only. While it waits:
// - switching the pane to another session sends nothing anywhere and keeps the text;
// - Cancel (the status's, or the reload hold's) ends the wait at once and keeps the text;
// - a listing slower than the bound sends nothing and keeps the text.
// The status says that nothing has been sent yet. Each case delays /api/sessions by 10 s and reloads.
// And after a web server restart, whose first answers are a skeleton that names no pane, a line sent
// at once waits through them and reaches its own terminal.
// Needs a Chromium: MESH_CHROMIUM=<path>; skipped without it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, test} from 'node:test';
import type {Page} from 'playwright-core';
import {REPO, TerminalMesh, countRows, rows, skip, waitForRow, withoutSince} from './terminal-browser-lib.ts';

const VIEW = {width: 1280, height: 800};
const HOLD_BOUND = 10_000;
const en = JSON.parse(fs.readFileSync(path.join(REPO, 'static', 'i18n', 'en.json'), 'utf8')) as Record<string, string>;
let mesh: TerminalMesh;
before(async () => {
  if (skip) return;
  mesh = new TerminalMesh();
  await mesh.start();
  // A few more sessions make the server's first description round after a restart take a while.
  for (const name of ['alpha', 'beta', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6']) await mesh.newShell(name);
});
after(async () => { await mesh?.stop(); });

// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: {id: string; provisional?: boolean; inputAck?: {version: number};
  conn: {name: string; created: number; cacheRestore: boolean; terminal: object | null} | null} | null;
declare const inventoryLoaded: boolean;
declare const inventoryObserved: boolean;
declare const paneTargets: {identity(id: string): unknown};
declare function find(id: string): unknown;
declare function rowAuthoritative(session: unknown): boolean;
declare const lineRecovery: {text: string} | null;
declare let linePending: {hold: unknown} | null;
declare const line: HTMLTextAreaElement;
declare function setActive(pane: typeof active): void;
declare function enterLine(): void;
declare function refresh(): Promise<unknown>;
declare const lastListing: {management?: {state?: string}} | null;
declare const Progress: typeof import('../static/known-sessions.ts');
declare const store: {get(key: string, fallback: null): unknown};
declare const KNOWN_KEY: string;

type Held = {pending: boolean; readOnly: boolean; status: string};
const held = (page: Page): Promise<Held> => page.evaluate(() => ({pending: !!linePending, readOnly: line.readOnly,
  status: document.querySelector('#line + section')?.textContent ?? ''}));

/** Reload with every listing delayed, then Enter on a line while the pane is still unnamed. */
async function holdLine(marker: string, cachedV1 = false): Promise<{page: Page; release: () => void}> {
  const page = await mesh.openPage('alpha', cachedV1 ? {width: 390, height: 844} : VIEW,
    undefined, undefined, {phone: cachedV1});
  // A reload can attach before the next listing only with a cached ACK identity.
  await page.waitForFunction(() => {
    const known = Progress.readKnown(store.get(KNOWN_KEY, null));
    return ['alpha', 'beta'].every(name => known?.rows.some(row =>
      row.name === name && row.created !== null && row.created > 0 && row.pty_capabilities?.length));
  });
  if (cachedV1) await page.evaluate(() => {
    const known = JSON.parse(localStorage.getItem('mesh.knownSessions')!);
    known.rows.find((row: {name: string}) => row.name === 'alpha').pty_capabilities = ['acknowledged_input_v1'];
    localStorage.setItem('mesh.knownSessions', JSON.stringify(known));
  });
  let release!: () => void;
  const listing = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/sessions*', async route => {
    try {
      await listing;
      await route.continue();
    } catch { /* the page closed meanwhile */ }
  });
  page.once('close', release);
  try {
    await page.reload();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1 && active.id === 'alpha',
      undefined, {timeout: 30_000});
    assert.equal(await page.evaluate(() => !!active?.provisional), true, 'the pane is not named yet');
    if (cachedV1) await page.waitForFunction(() => active?.inputAck?.version === 1 && active.conn?.cacheRestore === false);
    await page.evaluate((text) => { line.value = text; enterLine(); }, marker);
    const state = await held(page);
    assert.equal(state.pending, true);
    assert.equal(state.readOnly, true);
    assert.ok(state.status.includes(en['line.waitingList']), state.status);
    assert.ok(!state.status.includes(en['line.pending']), 'nothing was sent: the status must not say so');
    return {page, release};
  } catch (error) {
    release();
    await page.context().close();
    throw error;
  }
}

/** Shows `name` once the listings answer again, and tells whether its terminal holds `marker`. */
async function sessionHas(page: Page, name: string, marker: string): Promise<boolean> {
  await page.unrouteAll({behavior: 'ignoreErrors'});
  await page.waitForFunction(() => !active?.provisional, undefined, {timeout: 60_000});
  await page.evaluate((id) => (document.querySelector(`#list .item[data-id="${id}"]`) as HTMLElement).click(), name);
  await page.waitForFunction((id) => active?.id === id && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, name, {timeout: 20_000});
  await page.waitForTimeout(1500);
  return (await rows(page)).join('\n').includes(marker);
}

const flashText = (page: Page) => page.evaluate(() => document.querySelector('#flash')?.textContent ?? '');

for (const reselect of [false, true]) test(reselect
  ? 'leaving and reselecting a bound pane cancels held Enter before inventory arrives'
  : 'a bound terminal waits for the first observed inventory after a pending listing', {skip}, async () => {
  let pending = true;
  const page = await mesh.openPage('alpha', VIEW, undefined, undefined, {routes: async page => {
    await page.route('**/api/sessions*', async route => {
      if (!pending) return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({response, json: {...body, management: {...body.management, state: 'pending'}}});
    });
  }});
  try {
    await page.waitForFunction(() => inventoryLoaded && !inventoryObserved && !active?.provisional
      && (active?.conn?.terminal as {isBound(name: string, created: number): boolean})?.isBound(
        active!.conn!.name, active!.conn!.created));
    const marker = reselect ? 'HELD_RESELECT_795' : 'HELD_BEFORE_OBSERVATION';
    await page.evaluate(text => { line.value = text; enterLine(); }, 'echo ' + marker);
    const state = await held(page);
    assert.equal(state.pending, true);
    assert.ok(state.status.includes(en['line.waitingList']), state.status);
    if (reselect) {
      await page.evaluate(() => {
        const original = active;
        setActive(null);
        setActive(original);
      });
      pending = false;
      await page.waitForFunction(() => inventoryObserved && !linePending);
      assert.equal(await page.evaluate(() => line.value), 'echo ' + marker);
      assert.equal(await flashText(page), en['line.heldMoved']);
      assert.equal(await sessionHas(page, 'alpha', marker), false);
      return;
    }
    pending = false;
    await page.waitForFunction(() => inventoryObserved && !linePending && line.value === '');
    assert.equal(await flashText(page), '');
  } finally { pending = false; await page.context().close(); }
});

for (const scenario of ['bound', 'identifying', 'replaced'] as const) test({
  bound: 'a bound terminal waits for the first observed listing before sending a held line',
  identifying: 'a phone preserves held Enter when the same session first becomes identified',
  replaced: 'a phone cancels held Enter when the known incarnation changes',
}[scenario], {skip}, async () => {
  let pending = true;
  const phone = scenario !== 'bound';
  const marker = 'HELD_LINE_' + scenario;
  const page = await mesh.openPage('alpha', phone ? {width: 390, height: 844} : VIEW,
    undefined, undefined, {phone, routes: async page => {
    await page.clock.install();
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch({url: withoutSince(route.request().url())});
      const listing = await response.json() as {management?: Record<string, unknown>};
      await route.fulfill({response, json: pending
        ? {...listing, management: {...listing.management, state: 'pending'}, full: true, complete: false}
        : listing});
    });
  }});
  try {
    assert.equal(await page.evaluate(() => lastListing?.management?.state), 'pending');
    // Test identity changes independently of driver latency. The late-listing case below
    // exercises the real five-second deadline.
    await page.clock.pauseAt(new Date(Date.now() + HOLD_BOUND));
    if (scenario === 'identifying') await page.evaluate(() => { Reflect.deleteProperty(active!.conn!, 'created'); });
    if (scenario === 'replaced') await page.evaluate(() => { active!.conn!.created -= 1; });
    await page.evaluate(text => { line.value = text; enterLine(); }, `echo ${marker}`);
    assert.equal((await held(page)).pending, true, 'binding alone does not settle a pending inventory');
    assert.equal(await page.evaluate(() => line.value), `echo ${marker}`);
    assert.equal(await flashText(page), '', 'no premature missing-target refusal');
    pending = false;
    await page.clock.resume();
    await page.evaluate(() => refresh());
    if (scenario === 'replaced') {
      await page.waitForFunction(() => !linePending && line.readOnly && line.value === '');
      assert.equal(await page.evaluate(() => lineRecovery?.text), `echo ${marker}`);
      assert.ok(!(await rows(page)).join('\n').includes(marker));
      return;
    }
    await page.waitForFunction(() => !linePending && line.value === '', undefined, {timeout: 20_000});
    await page.waitForFunction(wanted => {
      const buffer = (active as unknown as {term: {buffer: {active: {length: number; getLine(y: number): {translateToString(trim: boolean): string} | undefined}}}})
        .term.buffer.active;
      return Array.from({length: buffer.length}, (_, y) => buffer.getLine(y)?.translateToString(true))
        .some(row => row?.trimEnd() === wanted);
    }, marker);
  } finally { await page.context().close(); }
});

test('an open socket does not send a line before terminal binding is confirmed', {skip}, async () => {
  const page = await mesh.openPage('alpha', VIEW);
  await page.waitForFunction(() => inventoryLoaded && active?.id === 'alpha' && !active.provisional
    && !!paneTargets.identity(active.id) && rowAuthoritative(find(active.id))
    && localTerminalSockets.get(active.conn?.terminal)?.readyState === 1,
    undefined, {timeout: 20_000});
  const marker = 'HELD_LINE_BINDING_6204';
  const heldBeforeRelease = await page.evaluate((text) => {
    const messages: string[] = [];
    (window as typeof window & {bindingMessages: string[]}).bindingMessages = messages;
    const banner = document.querySelector('#flash')!;
    new MutationObserver(() => { if (banner.textContent) messages.push(banner.textContent); })
      .observe(banner, {childList: true, subtree: true, characterData: true});
    const terminal = active!.conn!.terminal as {isBound: (name: string, created: string) => boolean};
    const isBound = terminal.isBound;
    terminal.isBound = () => false;
    try {
      line.value = text;
      enterLine();
      // An immediately captured target also sets linePending before the first await.
      return {held: !!linePending?.hold, readOnly: line.readOnly, value: line.value,
        flash: document.querySelector('#flash')?.textContent ?? ''};
    } finally {
      // The product's hold has a five-second bound. Keep the synthetic outage inside one browser
      // task so a delayed test runner cannot consume that bound between assertions and release.
      terminal.isBound = isBound;
    }
  }, `echo ${marker}`);
  assert.deepEqual(heldBeforeRelease, {held: true, readOnly: true, value: `echo ${marker}`, flash: ''},
    'the line waits without sending or refusing while binding is unconfirmed');
  try {
    await page.waitForFunction(() => !linePending && line.value === '', undefined, {timeout: 20_000});
  } catch (error) {
    const state = await page.evaluate(() => {
      const pending = linePending as {hold?: unknown; operation?: unknown} | null;
      const pane = active as typeof active & {inputAck?: {state: string; attached: boolean;
        binding: unknown; pendingBytes: number; blocked: boolean}};
      const connection = pane?.conn as {name: string; created: number; v2AwaitingCapability?: boolean;
        replaying?: boolean; replayPending?: boolean; terminal?: {isBound(name: string, created: number): boolean}};
      const ack = pane?.inputAck;
      return {messages: (window as typeof window & {bindingMessages: string[]}).bindingMessages,
        pending: !!pending, holding: !!pending?.hold, delivering: !!pending?.operation,
        textKept: !!line.value, bound: !!connection?.terminal?.isBound(connection.name, connection.created),
        awaitingCapability: connection?.v2AwaitingCapability, replaying: connection?.replaying,
        replayPending: connection?.replayPending, status: document.querySelector('#line + section')?.textContent,
        ack: ack && {state: ack.state, attached: ack.attached, bound: !!ack.binding,
          pendingBytes: ack.pendingBytes, blocked: ack.blocked}};
    });
    assert.fail(`${String(error)}; held-line state: ${JSON.stringify(state)}`);
  }
  await page.waitForFunction((wanted) => {
    const buffer = (active as unknown as {term: {buffer: {active: {length: number; getLine(y: number): {translateToString(trim: boolean): string} | undefined}}}})
      .term.buffer.active;
    for (let y = 0; y < buffer.length; y++) if (buffer.getLine(y)?.translateToString(true).includes(wanted)) return true;
    return false;
  }, marker, {timeout: 20_000});
  await page.context().close();
});

test('a phone preserves held Enter when cached ACK v1 upgrades to v2 for the same incarnation', {skip}, async () => {
  const marker = 'HELD_LINE_ACK_UPGRADE';
  const {page, release} = await holdLine('echo ' + marker, true);
  try {
    const created = await page.evaluate(() => active!.conn!.created);
    release();
    await page.waitForFunction(() => !linePending && active?.inputAck?.version === 2);
    assert.equal(await page.evaluate(() => active!.conn!.created), created);
    assert.equal(await page.evaluate(() => line.value), '', 'the held line was submitted');
    await waitForRow(page, marker);
    assert.equal(countRows(await rows(page), marker), 1, 'one Enter executed the command once');
  } finally { await page.context().close(); }
});

test('the pane switched to another session during the wait: sent nowhere, text kept', {skip}, async () => {
  const marker = 'echo HELD_LINE_MOVED_4127';
  const {page, release} = await holdLine(marker);
  await page.evaluate(() => (document.querySelector('#list .item[data-id="beta"]') as HTMLElement).click());
  await page.waitForFunction(() => active?.id === 'beta', undefined, {timeout: 9000});
  await page.waitForFunction(() => !linePending, undefined, {timeout: 30_000});
  assert.equal(await page.evaluate(() => line.value), marker);
  assert.equal(await page.evaluate(() => line.readOnly), false);
  assert.equal(await flashText(page), en['line.heldMoved']);
  release();
  assert.equal(await sessionHas(page, 'beta', 'HELD_LINE_MOVED_4127'), false, 'the line ran in beta');
  assert.equal(await sessionHas(page, 'alpha', 'HELD_LINE_MOVED_4127'), false, 'the line ran in alpha after all');
  await page.context().close();
});

for (const where of ['status', 'reload hold'] as const) {
  test(`Cancel (${where}) during the wait: the line is dropped at once, text kept`, {skip}, async () => {
    const marker = `echo HELD_LINE_CANCEL_${where === 'status' ? 'A' : 'B'}_5531`;
    const {page, release} = await holdLine(marker);
    const button = where === 'status' ? page.locator('#line + section button')
      : page.locator('#reload-status button', {hasText: en['reload.action.cancelEnter']});
    if (where === 'reload hold') await page.locator('#reload-status summary').click();
    await button.click();
    const state = await held(page);
    assert.equal(state.pending, false);
    assert.equal(state.readOnly, false);
    assert.equal(await page.evaluate(() => line.value), marker);
    release();
    assert.equal(await sessionHas(page, 'alpha', marker.slice(5)), false, 'a cancelled line was sent');
    await page.context().close();
  });
}

test('a listing slower than the bound: nothing sent, text kept, a message says why', {skip}, async () => {
  const marker = 'echo HELD_LINE_LATE_8810';
  const {page, release} = await holdLine(marker);
  const started = Date.now();
  await page.waitForFunction(() => !linePending, undefined, {timeout: HOLD_BOUND});
  assert.ok(Date.now() - started < HOLD_BOUND - 1000, 'the wait is bounded even while inventory is held');
  assert.equal(await page.evaluate(() => line.value), marker);
  assert.equal(await flashText(page), en['line.heldLate']);
  release();
  assert.equal(await sessionHas(page, 'alpha', 'HELD_LINE_LATE_8810'), false, 'a late line was sent');
  await page.context().close();
});

test('right after a server restart, a line waits through the skeleton and reaches its terminal', {skip}, async () => {
  const page = await mesh.openPage('alpha', VIEW);
  for (const round of [0, 1]) {
    await mesh.restartServer(0);
    await page.reload();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1 && active.id === 'alpha', undefined, {timeout: 20_000});
    const marker = `HELD_LINE_RESTART_${round}_6204`;
    await page.evaluate((text) => { line.value = text; enterLine(); }, `echo ${marker}`);
    await page.waitForFunction(() => !linePending, undefined, {timeout: 30_000});
    assert.equal(await flashText(page), '', `round ${round}: no refusal`);
    assert.equal(await page.evaluate(() => line.value), '', `round ${round}: the line was sent`);
    await page.waitForFunction((wanted) => {
      const buffer = (active as unknown as {term: {buffer: {active: {length: number; getLine(y: number): {translateToString(trim: boolean): string} | undefined}}}})
        .term.buffer.active;
      for (let y = 0; y < buffer.length; y++) if (buffer.getLine(y)?.translateToString(true).includes(wanted)) return true;
      return false;
    }, marker, {timeout: 20_000});
    assert.equal(await page.evaluate(() => active?.id), 'alpha');
  }
  await page.context().close();
});
