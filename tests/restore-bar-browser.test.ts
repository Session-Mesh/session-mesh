// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The restore bar in a real browser: after a PTY host restart the sidebar offers the lost sessions
// ("Restore N sessions"); its checklist chooses which come back, Restore recreates them, Ignore
// dismisses the offer. (The API behind it: tests/restore-batches-browser.test.ts, tests/restore-exact.test.ts.)
// Replaces tests/browser/test_restore_bar.py. The offer is a real snapshot of two sessions that a host
// restart has just ended, written before the server starts.
// Needs a Chromium: MESH_CHROMIUM=<path> (skipped without it; MESH_REQUIRE_BROWSER=1 makes the
// absence a failure) and the native PTY host of MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import type {Browser, Page} from 'playwright-core';
import {Desk, skip, launch, ui} from './browser-fixtures/batch3-desk.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const data: any;

const BAR = '#restore';
const GO = '#restore-go';
const LOST = ['alpha', 'beta'];
const offered = (page: Page): Promise<string[]> =>
  page.locator(`${BAR} input[data-name]`).evaluateAll(boxes => boxes.map(box => (box as HTMLElement).dataset.name!));

let browser: Browser;
let desk: Desk;
before(async () => { if (!skip) browser = await launch(); });
after(async () => { await browser?.close(); });
// Two sessions that a ptyhost restart has just ended: the snapshot saw them, then none.
beforeEach(async () => {
  if (skip) return;
  desk = await Desk.start(browser, where => {
    const lost = LOST.map((name, index) => {
      const cwd = path.join(where.home, `${name}-dir`);
      fs.mkdirSync(cwd, {recursive: true});
      return {name, cwd, created: 1000 + index, cmd: null, lost_at: Date.now() / 1000,
        org: {label: null, folder: null, rank: null}, agent: null};
    });
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'sessions-snapshot.json'), JSON.stringify({version: 1, host: null, live: [], lost}));
  });
});
afterEach(async () => { await desk?.stop(); });

async function openOffer(page: Page): Promise<void> {
  await desk.signIn(page);
  await page.locator(GO).waitFor({timeout: 10000});
}

async function newPage(): Promise<Page> {
  const context = await desk.context();
  return context.newPage();
}

describe('the restore bar', {skip}, () => {
  test('the bar offers every lost session and the checklist chooses', async () => {
    const page = await newPage();
    await openOffer(page);
    assert.deepEqual((await offered(page)).sort(), LOST);
    assert.equal(await page.locator(`${BAR} input[data-name]:checked`).count(), 2);
    assert.equal(await page.locator(GO).innerText(), ui('restore.go', {n: 2}));
    assert.ok((await page.locator('.restore-head').innerText()).includes(ui('restore.lost', {n: 2})));

    await page.locator(`${BAR} input[data-name="beta"]`).uncheck();
    assert.equal(await page.locator(GO).innerText(), ui('restore.go', {n: 1}));
    await page.locator(`${BAR} input[data-name="alpha"]`).uncheck();
    assert.ok(await page.locator(GO).isDisabled());
    await page.locator(`${BAR} input[data-name="alpha"]`).check();
    assert.ok(await page.locator(GO).isEnabled());
  });

  test('Restore recreates only the checked sessions', async () => {
    const page = await newPage();
    await openOffer(page);
    await page.locator(`${BAR} input[data-name="beta"]`).uncheck();
    await page.locator(GO).click();

    await page.waitForFunction(() => data.mesh.some((s: any) => s.name === 'alpha'), undefined, {timeout: 10000});
    await page.waitForFunction(() => document.querySelectorAll('#restore input[data-name]').length === 1
      && document.querySelector('#restore input[data-name=beta]'), undefined, {timeout: 10000});
    assert.deepEqual(await page.evaluate(() => data.mesh.map((s: any) => s.name)), ['alpha']);
    assert.deepEqual(desk.lostNames(), ['beta']);
  });

  test('Ignore dismisses the offer without starting anything', async () => {
    const page = await newPage();
    await openOffer(page);
    await page.locator('#restore-ignore').click();

    await page.waitForFunction(() => document.getElementById('restore')!.hidden, undefined, {timeout: 10000});
    assert.equal(await page.evaluate(() => data.mesh.length), 0);
    assert.deepEqual(desk.lostNames(), []);
    await page.reload();
    await page.waitForFunction(() => data && data.mesh);
    assert.ok(await page.locator(BAR).isHidden());
  });

  test('a bulk restore names every refused session', async () => {
    const refusal = 'the saved command is a shell string Mesh cannot parse: resume refused';
    const results = Object.fromEntries(LOST.map(name => [name, {ok: false, error: refusal}]));
    const page = await newPage();
    await page.route('**/api/restore', route => route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({results})}));
    await openOffer(page);
    await page.locator(GO).click();
    const error = ui('server.resumeRefusedShellString');
    const expected = ui('restore.failed', {n: 2, failures: LOST.map(name => ui('restore.failedItem', {name, error})).join('; ')});
    await page.waitForFunction(text => document.querySelector('#flash')!.textContent === text, expected);
    // long enough to read: still on screen after the 1.6 s of an ordinary message
    await page.waitForTimeout(3000);
    assert.ok(await page.locator('#flash').isVisible());
    assert.equal(await page.locator('#flash').innerText(), expected);
    assert.equal(await page.locator('#flash').getAttribute('role'), 'status');
    assert.deepEqual((await offered(page)).sort(), LOST);
  });
});
