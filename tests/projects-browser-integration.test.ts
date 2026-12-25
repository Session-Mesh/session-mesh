// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Page } from 'playwright-core';
import { ProjectsUiFixture } from './helpers/projects-ui.ts';
const skip = !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
const boot = 'a'.repeat(64), revision = `cfg1_${'b'.repeat(64)}`;
async function nativeFixture(page: Page) {
  const requests: Record<string, unknown>[] = [];
  await page.route('**/api/projects/v1', async route => {
    const value = route.request().postDataJSON(); requests.push(value);
    const base = { kind: 'mesh-project-reply', version: 1, op: value.op, boot, status: 'ok', revision, machine_id: 'host' };
    const project = { id: 'one', title: 'One', folders_total: 0, sources_total: 1, sessions_total: 0, participations_total: 0,
      repository: { url: 'https://example.com/repo' }, sources: [{ id: 'roadmap', kind: 'roster', label: 'Board' }] };
    if (value.op === 'project_list') return route.fulfill({ json: { ...base, projects: [{ id: 'one', title: 'One' }, { id: 'two', title: 'Two' }], complete: true, total: 2 } });
    if (value.op === 'project_read') {
      let observation_settings;
      if (value.settings?.kind === 'project') observation_settings = { kind: 'project', plan: { repository: false, source_ids: ['roadmap'] },
        repository: { url: 'https://example.com/repo', local_path: '/saved\npath', primary_ref: 'refs/heads/main' },
        source_summaries: [{ id: 'roadmap', kind: 'roster', label: 'Board', selector_configured: true }] };
      if (value.settings?.kind === 'source') observation_settings = { kind: 'source', source: { id: 'roadmap', kind: 'roster', label: 'Board', selector: { kind: 'board', path: '/board\nfile.json' } } };
      return route.fulfill({ json: { ...base, project: { ...project, id: value.project_id, title: value.project_id === 'two' ? 'Two' : 'One' }, ...(observation_settings ? { observation_settings } : {}) } });
    }
    if (value.op === 'project_settings') return route.fulfill({ json: { ...base, status: 'conflict', code: 'revision-conflict' } });
    return route.fulfill({ json: base });
  });
  return requests;
}
describe('integrated Projects typed settings and intentional edge navigation', { skip }, () => {
  const fixture = new ProjectsUiFixture(path.resolve(import.meta.dirname, '..'));
  before(() => fixture.start()); after(() => fixture.stop());
  test('lazy source projection preserves raw DOM-unrepresentable locators on unrelated edit and conflict draft', async () => {
    const { page, input, sockets } = await fixture.sessionPage();
    try {
      const requests = await nativeFixture(page); await fixture.enter(page);
      await page.locator('#project-overview h2').filter({ hasText: 'One' }).waitFor();
      await page.getByRole('button', { name: 'Project settings', exact: true }).click();
      await page.getByRole('button', { name: 'Configure Board', exact: true }).click();
      await page.getByLabel('Local board file or pipeline root', { exact: true }).waitFor();
      await page.getByLabel('Project name', { exact: true }).fill('Renamed');
      await page.getByRole('button', { name: 'Save settings', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('dialog[open] [role=status]')?.textContent?.includes('changed'));
      const mutation = requests.find(value => value.op === 'project_settings'); assert.ok(mutation);
      assert.deepEqual(mutation.patch, { title: 'Renamed' });
      assert.equal(await page.getByLabel('Project name', { exact: true }).inputValue(), 'Renamed');
      assert.equal(requests.filter(value => value.op === 'project_read' && (value.settings as { kind?: string })?.kind === 'source').length, 1);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.locator('#projects-return').click(); await fixture.continuity(page, sockets, input);
    } finally { await page.close(); }
  });
  const track = '.xterm :is(.scrollbar.vertical, .xterm-scrollbar.xterm-vertical)';
  for (const preview of [false, true]) test(`edge intents switch only list/mode while excluded controls and clean taps retain access (preview=${preview})`, async () => {
    const { page, input, sockets } = await fixture.sessionPage(true, undefined, false, 'en-US', preview);
    try {
      assert.equal(await page.evaluate(preview
        ? 'active.term.constructor === terminalPreview?.Terminal && active.term.constructor !== window.Terminal'
        : 'active.term.constructor === window.Terminal'), true, 'the requested terminal engine is active');
      await fixture.optIntoLegacy(page);
      await nativeFixture(page);
      const swipe = async (from: number, to: number, dy = 0, selector = '#main') => page.evaluate(({ from, to, dy, selector }) => {
        const target = document.querySelector(selector)!;
        target.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 71, pointerType: 'touch', isPrimary: true, button: 0, clientX: from, clientY: 240, bubbles: true }));
        target.dispatchEvent(new PointerEvent('pointermove', { pointerId: 71, pointerType: 'touch', isPrimary: true, clientX: to, clientY: 240 + dy, bubbles: true, cancelable: true }));
        target.dispatchEvent(new PointerEvent('pointerup', { pointerId: 71, pointerType: 'touch', isPrimary: true, clientX: to, clientY: 240 + dy, bubbles: true }));
      }, { from, to, dy, selector });
      await swipe(388, 320);
      assert.equal(await page.locator('#mobile-panels-sheet').isVisible(), true);
      assert.equal(await page.evaluate(() => document.body.classList.contains('projecting')), false);
      await page.keyboard.press('Escape');
      await page.locator('#btn-menu').click();
      await page.locator('#btn-projects').click();
      await page.locator('#btn-mobile-panels').click();
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.body.classList.contains('projecting')), true);
      await swipe(1, 80, 40); assert.equal(await page.evaluate(() => document.body.classList.contains('projecting')), true);
      await swipe(1, 80); assert.equal(await page.evaluate(() => document.body.classList.contains('projecting')), false);
      assert.equal(await page.evaluate(() => document.body.classList.contains('drawer')), true);
      await page.locator('#btn-close-sessions').click();
      // Keep xterm's auto-hiding track visible so the gesture starts on the
      // track itself, above its thumb, even on a slow browser.
      await page.mouse.move(388, 240);
      await page.waitForFunction(selector => document.elementFromPoint(388, 240)?.matches(selector), track);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 388, y: 240 }] });
      for (const x of [378, 368, 358, 348, 338, 328, 318]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 240 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
      assert.equal(await page.locator('#mobile-panels-sheet').isVisible(), true, 'incremental actual touch opens Panes');
      assert.equal(await page.evaluate(() => document.body.classList.contains('projecting')), false);
      await page.keyboard.press('Escape'); await fixture.continuity(page, sockets, input);
      // A mouse click on the same track still scrolls towards the top.
      await page.mouse.move(388, 240);
      await page.waitForFunction(selector => document.elementFromPoint(388, 240)?.matches(selector), track);
      await page.mouse.click(388, 240);
      await page.waitForFunction('active.term.buffer.active.viewportY < window.sessionViewport');
      // A height-only refit must keep the clicked line, even with a prior reader anchor.
      await fixture.waitForTermFit(page);
      const reader = () => page.evaluate(`({ y: active.term.buffer.active.viewportY, rows: active.term.rows,
        anchor: active.conn.preserveViewport?.row, follow: active.conn.followOutput, previous: window.sessionViewport })`);
      const clicked = await reader();
      assert.ok(clicked.y < clicked.previous);
      assert.equal(clicked.follow, false);
      assert.equal(clicked.anchor, clicked.y, 'the track press anchors the clicked row before refitting');
      await page.setViewportSize({ width: 390, height: 700 });
      await fixture.waitForTermFit(page);
      const resized = await reader();
      assert.ok(resized.rows < clicked.rows, 'the terminal actually refitted');
      assert.equal(resized.follow, false);
      assert.equal(resized.y, clicked.y, 'the track click supersedes the old history position');
      await fixture.continuity(page, sockets, input, false);
    } finally { await page.close(); }
  });
});
