// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// An explicit session choice is ready for immediate terminal input. Attaching a terminal is
// deliberately asynchronous: xterm is hidden for its first fit, then its socket opens. Focus
// therefore belongs to the user action which selected a session, not to the generic attach/restore
// path. Replaces tests/browser/test_session_selection_focus.py. Needs a Chromium
// (MESH_CHROMIUM=<path>) and the native PTY host (MESH_PTYHOST_CMD); skipped without a Chromium
// (MESH_REQUIRE_BROWSER=1 makes the absence a failure).
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {TerminalMesh} from './terminal-browser-lib.ts';
import {DESKTOP, PHONE, plainShell, ui, uniqueName} from './browser-fixtures/batch1-terminal.ts';

const skip = !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

// Script-scope bindings of static/app.js.
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;
declare const data: any;
declare const $: (selector: string) => any;

const mesh = new TerminalMesh(plainShell());

/** A page that knows the new session `name` but has not selected it. */
async function openMesh(name: string, phone: boolean): Promise<Page> {
  await mesh.newShell(name);
  const page = await mesh.signIn(phone ? PHONE : DESKTOP, undefined, undefined, {phone});
  await page.waitForFunction(name => data?.mesh?.some((s: {id: string}) => s.id === name), name, {timeout: 10000});
  return page;
}

const waitForTerminal = (page: Page, name: string) => page.waitForFunction(name =>
  active?.id === name && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN, name, {timeout: 10000});

describe('an explicit session choice is ready for terminal input in real Chromium', {skip}, () => {
  before(() => mesh.start());
  after(() => mesh.stop());

  const scenario = (phone: boolean, prefix: string, body: (page: Page, name: string) => Promise<void>) => async (): Promise<void> => {
    const name = uniqueName(prefix);
    const page = await openMesh(name, phone);
    try { await body(page, name); } finally { await page.context().close(); }
  };

  test('a sidebar selection focuses the desktop terminal', scenario(false, 'focus-desktop', async (page, name) => {
    await page.click(`#list .item[data-id="${name}"]`);
    await waitForTerminal(page, name);
    await page.waitForFunction(() => document.activeElement === active.term.textarea, undefined, {timeout: 3000});
  }));

  test('a sidebar selection focuses the phone input line', scenario(true, 'focus-phone', async (page, name) => {
    await page.getByRole('button', {name: ui('bar.sessions'), exact: true}).click();
    await page.click(`#list .item[data-id="${name}"]`);
    await waitForTerminal(page, name);
    await page.waitForFunction(() => !$('#line').hidden && document.activeElement === $('#line-text'), undefined, {timeout: 3000});
  }));

  test('a programmatic terminal show does not take the desktop focus', scenario(false, 'focus-programmatic', async (page, name) => {
    await page.focus('#btn-new');
    await page.evaluate(name => active.show(name), name);
    await waitForTerminal(page, name);
    // Let both the initial xterm fit and the socket open settle: neither is an explicit request to type
    // in that terminal.
    await page.waitForTimeout(200);
    assert.ok(await page.evaluate(() => document.activeElement === $('#btn-new')));
  }));

  test('restoring a terminal does not take the desktop focus', scenario(false, 'focus-restore', async (page, name) => {
    // Select once so this terminal is part of the persisted workspace, then reload. Restore is not
    // another user selection.
    await page.click(`#list .item[data-id="${name}"]`);
    await waitForTerminal(page, name);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.reload({waitUntil: 'domcontentloaded'});
    await waitForTerminal(page, name);
    await page.waitForTimeout(200);
    assert.ok(!await page.evaluate(() => document.activeElement === active.term.textarea));
    assert.ok(!await page.evaluate(() => document.activeElement === $('#line-text')));
  }));
});
