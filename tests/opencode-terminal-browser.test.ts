// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// How a full-screen agent TUI such as OpenCode behaves in the page, with a witness program instead of the agent:
// it is on the alternate screen and asks for mouse reports and bracketed paste, as OpenCode does (observed on
// OpenCode 1.18.35: alternate buffer, mouse tracking "any"). Then no scrollback setting is needed (there is
// no "Enable Codex scrollback" equivalent): the wheel and a touch swipe reach the program, which scrolls its own
// view, and the phone input line pastes "/status" as one bracketed block followed by Enter.
// A real PTY host, mesh-web and Chromium (MESH_CHROMIUM; skipped without it).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {REPO, rows, settle, skip, TerminalMesh, typeLine} from './terminal-browser-lib.ts';
import {offsetOf, waitForStatusCommand, witnessStatus} from './alt-screen-witness-lib.ts';
import {READY_TIMEOUT_MS} from './helpers/browser-launch.ts';

type Line = {translateToString(trim: boolean): string};
type Pane = {term: {cols: number; buffer: {active: {type: string; length: number; getLine(y: number): Line | undefined}};
  modes: {mouseTrackingMode: string}}; conn: {terminal: object} | null};
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: Pane;

const WITNESS = path.join(REPO, 'tests', 'fixtures', 'alt-screen-witness.mjs');
const DESKTOP = {width: 1100, height: 700};
const PHONE = {width: 390, height: 780};
let mesh: TerminalMesh;

before(async () => {
  if (skip) return;
  mesh = new TerminalMesh();
  await mesh.start();
  await mesh.newShell('witness');
});
after(async () => { await mesh?.stop(); });

const bufferKind = (page: Page): Promise<[string, string]> =>
  page.evaluate(() => [active.term.buffer.active.type, active.term.modes.mouseTrackingMode]);

async function startWitness(page: Page, args = ''): Promise<void> {
  await typeLine(page, `exec node ${WITNESS} ${args}`.trim());
  await witnessStatus(page, READY_TIMEOUT_MS);
  await settle(page);
}

async function swipe(page: Page, distance: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const box = (await page.locator('.pane.active .xterm-screen').boundingBox())!;
  const x = box.x + box.width / 2, y0 = box.y + box.height * 0.3;
  const touch = (type: string, y: number) => cdp.send('Input.dispatchTouchEvent',
    {type, touchPoints: type === 'touchEnd' ? [] : [{x, y}]} as never);
  await touch('touchStart', y0);
  for (let step = 1; step <= 12; step += 1) { await touch('touchMove', y0 + (distance * step) / 12); await page.waitForTimeout(16); }
  await touch('touchEnd', y0 + distance);
  await page.waitForTimeout(900);
}

declare function find(id: string): {created: number; agent?: {type?: string; foreground?: boolean} | null} | undefined;
declare function restorePiFullscreenScroll(id: string, created: number): void;

describe('full-screen agent TUI in the page', {skip}, () => {
  test('desktop: alternate screen with mouse reporting; the wheel scrolls the program view', async () => {
    const page = await mesh.openPage('witness', DESKTOP);
    await startWitness(page);
    const [type, mouse] = await bufferKind(page);
    assert.equal(type, 'alternate');
    assert.notEqual(mouse, 'none');
    const bottom = await offsetOf(page);
    assert.ok(bottom > 100, `the view starts at the bottom of the 200 items (offset ${bottom})`);
    const box = (await page.locator('.pane.active .xterm-screen').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let notch = 0; notch < 4; notch += 1) { await page.mouse.wheel(0, -120); await page.waitForTimeout(80); }
    await page.waitForTimeout(300);
    const scrolled = await offsetOf(page);
    assert.ok(scrolled < bottom, `the wheel moved the program view up (${bottom} -> ${scrolled})`);
    for (let notch = 0; notch < 8; notch += 1) { await page.mouse.wheel(0, 120); await page.waitForTimeout(80); }
    await page.waitForTimeout(300);
    assert.ok(await offsetOf(page) > scrolled, 'and back down');
    await page.context().close();
  });

  test('after a replay cut at 2 MiB the host restores the modes; the explicit OpenCode recovery stays harmless', async () => {
    await mesh.newShell('recovery');
    const named = path.join(mesh.scratch, 'opencode');   // a program the kernel names opencode, as discovery sees OpenCode
    fs.copyFileSync(process.execPath, named);
    fs.chmodSync(named, 0o755);
    const first = await mesh.openPage('recovery', DESKTOP);
    await typeLine(first, `exec ${named} ${WITNESS} churn`);
    await first.waitForFunction(() => find('recovery')?.agent?.type === 'opencode' && find('recovery')?.agent?.foreground === true,
      undefined, {timeout: 20000});
    await first.waitForTimeout(4000);   // the churn is over
    await first.context().close();
    const page = await mesh.openPage('recovery', DESKTOP);
    await page.waitForFunction(() => find('recovery')?.agent?.type === 'opencode', undefined, {timeout: 20000});
    const [type, mouse] = await bufferKind(page);
    assert.deepEqual([type, mouse], ['alternate', 'any'], 'the host replays the program modes before the cut window');
    const box = (await page.locator('.pane.active .xterm-screen').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const before = await offsetOf(page);
    for (let notch = 0; notch < 4; notch += 1) { await page.mouse.wheel(0, -120); await page.waitForTimeout(80); }
    await page.waitForTimeout(300);
    const scrolled = await offsetOf(page);
    assert.ok(scrolled < before, `the wheel reaches the program without the recovery (${before} -> ${scrolled})`);
    await page.evaluate(() => restorePiFullscreenScroll('recovery', find('recovery')!.created));
    await page.waitForTimeout(300);
    for (let notch = 0; notch < 4; notch += 1) { await page.mouse.wheel(0, -120); await page.waitForTimeout(80); }
    await page.waitForTimeout(500);
    assert.ok(await offsetOf(page) < scrolled, 'the recovery, kept for older hosts, leaves the wheel working');
    await page.context().close();
  });

  test('OpenCode 2 modes (focus, synchronized output, grapheme and colour-scheme reports): wheel, paste and the replay', async () => {
    await mesh.newShell('witness-v2');
    const page = await mesh.openPage('witness-v2', DESKTOP);
    try {
      await startWitness(page, 'v2');
      assert.deepEqual(await bufferKind(page), ['alternate', 'any']);
      const bottom = await offsetOf(page);
      const box = (await page.locator('.pane.active .xterm-screen').boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let notch = 0; notch < 4; notch += 1) { await page.mouse.wheel(0, -120); await page.waitForTimeout(80); }
      await page.waitForTimeout(300);
      assert.ok(await offsetOf(page) < bottom, 'the wheel scrolls the program view');
    } finally { await page.context().close(); }
    // A page that attaches afterwards gets the replay: the modes and the view are rebuilt from it.
    const again = await mesh.openPage('witness-v2', DESKTOP);
    try { assert.deepEqual(await bufferKind(again), ['alternate', 'any'], 'the replay carries the OpenCode 2 modes'); }
    finally { await again.context().close(); }
  });

  test('OpenCode 2 modes on a phone: a swipe and the input line (one bracketed paste) reach the program', async () => {
    const page = await mesh.signIn(PHONE, undefined, undefined, {phone: true});
    await page.evaluate(() => (document.querySelector('#list .item[data-id="witness-v2"]') as HTMLElement).click());
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
    await settle(page);
    // Resize the browser so normal pane refits keep the narrow geometry after Enter.
    await page.waitForFunction(() => active?.term?.cols > 0 &&
      (document.querySelector('.pane.active .xterm-screen')?.getBoundingClientRect().width ?? 0) > 0,
    undefined, {timeout: READY_TIMEOUT_MS});
    const screen = page.locator('.pane.active .xterm-screen');
    const box = (await screen.boundingBox())!;
    const cols = await page.evaluate(() => active.term.cols);
    const cellWidth = box.width / cols;
    const targetCols = 20;
    await page.setViewportSize({width: PHONE.width - Math.round((cols - targetCols) * cellWidth), height: PHONE.height});
    await page.waitForFunction(expected => active.term.cols === expected, targetCols, {timeout: 5000});
    const before = await offsetOf(page);
    await swipe(page, 300);
    const {offset: after} = await witnessStatus(page, 5000, status => status.offset < before);
    assert.ok(after < before, 'a swipe scrolls the program view');
    await page.locator('#line-text').fill('/status');
    await page.locator('#line-text').press('Enter');
    await waitForStatusCommand(page);
    assert.equal(await page.evaluate(() => active.term.cols), targetCols);
    const physical = await rows(page);
    const start = physical.findIndex(row => row.startsWith(' |offset='));
    assert.ok(start >= 0 && physical[start + 1]?.startsWith('w|'), 'the status spans physical rows');
    await page.context().close();
  });

  test('OpenCode 2 modes, after a replay cut at 2 MiB: restored by the host, and the explicit recovery stays harmless', async () => {
    await mesh.newShell('recovery-v2');
    const named = path.join(mesh.scratch, 'opencode');
    if (!fs.existsSync(named)) { fs.copyFileSync(process.execPath, named); fs.chmodSync(named, 0o755); }
    const first = await mesh.openPage('recovery-v2', DESKTOP);
    await typeLine(first, `exec ${named} ${WITNESS} churn v2`);
    await first.waitForFunction(() => find('recovery-v2')?.agent?.type === 'opencode' && find('recovery-v2')?.agent?.foreground === true,
      undefined, {timeout: 20000});
    await first.waitForTimeout(5000);   // the churn is over
    await first.context().close();
    const page = await mesh.openPage('recovery-v2', DESKTOP);
    await page.waitForFunction(() => find('recovery-v2')?.agent?.type === 'opencode', undefined, {timeout: 20000});
    assert.deepEqual(await bufferKind(page), ['alternate', 'any'], 'the host replays the program modes before the cut window');
    const box = (await page.locator('.pane.active .xterm-screen').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const before = await offsetOf(page);
    await page.evaluate(() => restorePiFullscreenScroll('recovery-v2', find('recovery-v2')!.created));
    await page.waitForTimeout(300);
    for (let notch = 0; notch < 4; notch += 1) { await page.mouse.wheel(0, -120); await page.waitForTimeout(80); }
    await page.waitForTimeout(500);
    assert.ok(await offsetOf(page) < before, 'after the recovery the wheel reaches the program');
    await page.context().close();
  });

  test('phone: a swipe reaches the program as wheel reports; the input line pastes a slash command', async () => {
    const page = await mesh.signIn(PHONE, undefined, undefined, {phone: true});
    await page.evaluate(() => (document.querySelector('#list .item[data-id="witness"]') as HTMLElement).click());
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
    await settle(page);
    const {offset: before} = await witnessStatus(page, 15000);
    await swipe(page, 300);
    const {offset: after} = await witnessStatus(page, 5000, status => status.offset < before);
    assert.ok(after < before, `a downward swipe scrolls the program view up (${before} -> ${after})`);
    await page.locator('#line-text').fill('/status');
    await page.locator('#line-text').press('Enter');
    await waitForStatusCommand(page);
  });
});
