// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {startMesh} from './mesh-server-lib.ts';
import {chromiumLaunchOptions} from './helpers/browser-launch.ts';

const CHROMIUM = process.env.MESH_CHROMIUM || '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

for (const [locale, width, button, title] of [
  ['en-US', 1440, 'Review migration', 'Claude configuration migration'],
  ['fr-FR', 390, 'Examiner la migration', 'Migration de la configuration Claude'],
] as const) {
  test(`startup migration proposal: ${locale}, ${width}px`, {skip, timeout: 60_000}, async () => {
    const mesh = await startMesh('claude-startup-', {CLAUDE_CONFIG_DIR: undefined}, scratch => {
      fs.mkdirSync(path.join(scratch.home, '.claude'), {mode: 0o700});
      fs.writeFileSync(path.join(scratch.home, '.claude.json'), 'PRIVATE-CLAUDE-OLD', {mode: 0o600});
      fs.writeFileSync(path.join(scratch.home, '.claude/.claude.json'), 'PRIVATE-CLAUDE-NEW', {mode: 0o600});
    });
    try {
      const browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--mute-audio']));
      try {
        const context = await browser.newContext({locale, viewport: {width, height: 900}});
        const page = await context.newPage();
        const errors: string[] = [], writes: string[] = [];
        page.on('pageerror', error => errors.push(String(error)));
        page.on('request', request => {
          if (request.url().includes('/api/config') && request.method() !== 'GET') writes.push(request.url());
        });
        await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
        const notice = page.locator('#claude-config-notice');
        await notice.waitFor({state: 'visible'});
        await page.getByRole('button', {name: button, exact: true}).click();
        const dialog = page.locator('#dlg-claude-config');
        assert.equal(await dialog.isVisible(), true);
        assert.equal(await dialog.locator('h2').textContent(), title);
        assert.equal(await dialog.locator('ol li').count(), 5);
        assert.ok(!(await dialog.textContent())?.includes('PRIVATE-CLAUDE'));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
        await page.keyboard.press('Escape');
        assert.equal(await dialog.isVisible(), false);
        assert.equal(await notice.isVisible(), true, 'closing guidance does not acknowledge migration');
        await page.reload();
        await notice.waitFor({state: 'visible'});
        assert.equal(fs.readFileSync(path.join(mesh.home, '.claude.json'), 'utf8'), 'PRIVATE-CLAUDE-OLD');
        assert.equal(fs.readFileSync(path.join(mesh.home, '.claude/.claude.json'), 'utf8'), 'PRIVATE-CLAUDE-NEW');
        assert.deepEqual(writes, []);
        // Dismissing is remembered for the reported pair only, across a reload, until another pair is observed.
        const dismissName = locale === 'en-US' ? 'Dismiss this notice until the configuration layout changes'
          : 'Masquer cet avis jusqu’à un changement de la disposition de la configuration';
        await page.getByRole('button', {name: dismissName, exact: true}).click();
        assert.equal(await notice.isVisible(), false);
        assert.notEqual(await page.evaluate('document.activeElement === document.body'), true, 'focus leaves the body after Dismiss');
        await page.reload();
        await page.waitForFunction(() => typeof observeClaudeConfigLayout === 'function');
        await page.waitForTimeout(500);
        assert.equal(await notice.isVisible(), false, 'dismissed pair stays hidden after a reload');
        await page.evaluate('observeClaudeConfigLayout({claude_config_layout:{state:"legacy-only",default_layout:"legacy"}})');
        assert.equal(await notice.isVisible(), true, 'a different pair shows the notice again');
        await page.evaluate('observeClaudeConfigLayout({claude_config_layout:{state:"split",default_layout:"legacy"}})');
        assert.equal(await notice.isVisible(), true, 'the earlier dismissal did not survive the other pair: the first pair is shown again');
        await page.evaluate('observeClaudeConfigLayout({claude_config_layout:null})');
        await page.evaluate('observeClaudeConfigLayout({claude_config_layout:{state:"split",default_layout:"legacy"}})');
        assert.equal(await notice.isVisible(), true, 'a layout reported again after none is shown again');
        // A later config report refreshes the advice, including the resolved/older-server case.
        await page.evaluate('observeClaudeConfigLayout({claude_config_layout:null})');
        assert.equal(await notice.isVisible(), false);
        await page.evaluate('observeClaudeConfigLayout({claude_config_layout:{state:"legacy-only",default_layout:"redirected"}})');
        await page.getByRole('button', {name: button, exact: true}).click();
        await page.evaluate('localMesh.then(control=>control.dispose())');
        assert.equal(await notice.isVisible(), false);
        assert.equal(await dialog.isVisible(), false);
        await page.evaluate('observeClaudeConfigLayout({claude_config_layout:{state:"split",default_layout:"legacy"}})');
        assert.equal(await notice.isVisible(), false, 'disposed page ignores late advice');
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    } finally { await mesh.stop(); }
  });
}
