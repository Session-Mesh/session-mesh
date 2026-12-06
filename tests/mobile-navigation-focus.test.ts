// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Direct ratchet runner: 0 pass, 1 assertion failure, 2 setup/runtime error.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const active: any, panes: any[], projecting: boolean;
declare function addPane(id?: string): void;
declare function addTab(group: any, id?: string): void;
declare function setProjects(on: boolean): void;

async function check(which: 'panes' | 'scrolled-panes' | 'drawer') {
  if (!process.env.MESH_CHROMIUM) throw new Error('MESH_CHROMIUM is required for acceptance');
  // The ratchet extracts an old tree without dependencies and supplies NODE_PATH.
  // ESM ignores NODE_PATH, so expose those installed dependencies only for this run.
  const modules = path.resolve(import.meta.dirname, '..', 'node_modules');
  const installed = process.env.NODE_PATH?.split(path.delimiter)
    .find(folder => fs.existsSync(path.join(folder, 'playwright-core')));
  const linkDependencies = !fs.existsSync(modules) && !!installed;
  let mesh: import('./terminal-browser-lib.ts').TerminalMesh | undefined;
  try {
    if (linkDependencies) fs.symlinkSync(installed!, modules, 'dir');
    // Load failures are setup errors, never a successful red assertion.
    const {TerminalMesh} = await import('./terminal-browser-lib.ts');
    mesh = new TerminalMesh();
    await mesh.start();
    await mesh.newShell('focus-a');
    await mesh.newShell('focus-b');
    const page = await mesh.openPage('focus-a', {width: 390, height: 800}, undefined, undefined, {phone: true});
    if (which !== 'drawer') {
      await page.evaluate(scrolled => {
        if (scrolled) {
          const firstGroup = active.group;
          for (let i = 0; i < 10; i++) addTab(firstGroup);
          addPane('focus-a');
        }
        (window as any).__survivor = active;
        (window as any).__terminal = active.term;
        addTab(active.group, 'focus-b');
      }, which === 'scrolled-panes');
      await page.locator('#btn-mobile-panels').click();
      await page.locator('#mobile-panels-list .mobile-panel-row > button:last-child').last().click();
      assert.equal(await page.evaluate(() => panes.length), which === 'scrolled-panes' ? 12 : 1);
      assert.equal(await page.evaluate(() => active.group.tabs.length), 1);
      assert.equal(await page.locator('.workspace-group.group-active .workspace-tabs').evaluate(el => el.getBoundingClientRect().height), 0);
      assert.ok(await page.evaluate(() => active === (window as any).__survivor && active.term === (window as any).__terminal));
      assert.ok(await page.locator('#mobile-panels-sheet').isVisible());
      assert.ok(await page.evaluate(() => {
        const focused = document.activeElement as HTMLElement;
        const box = focused.getBoundingClientRect();
        const dialog = document.querySelector('#mobile-panels-sheet')!;
        const bounds = dialog.getBoundingClientRect();
        return dialog.contains(focused) && box.width > 0 && box.height > 0
          && box.top >= Math.max(0, bounds.top) && box.bottom <= Math.min(innerHeight, bounds.bottom);
      }), 'closing a tab through Panes must leave visible focus inside its open modal');
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-mobile-panels');
    } else {
      await page.evaluate(() => setProjects(true));
      await page.locator('#btn-projects-menu').click();
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), false);
      assert.equal(await page.evaluate(() => projecting), true, 'one Escape dismisses only Project navigation');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-projects-menu');
    }
  } finally {
    try { await mesh?.stop(); }
    finally { if (linkDependencies) fs.unlinkSync(modules); }
  }
}

if (process.env.NODE_TEST_CONTEXT) {
  for (const which of ['panes', 'scrolled-panes', 'drawer'] as const) test(`mobile navigation focus: ${which}`, {
    timeout: 60000, skip: !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER,
  }, () => check(which));
} else {
  process.once('uncaughtException', error => { console.error(error); process.exit(2); });
  try {
    await check('panes');
    await check('scrolled-panes');
    await check('drawer');
    console.log('Mobile navigation focus: PASS');
  } catch (error) {
    console.error(error);
    process.exitCode = error instanceof assert.AssertionError ? 1 : 2;
  }
}
