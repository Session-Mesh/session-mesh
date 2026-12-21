// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Run directly with AC-1 … AC-10: 0 pass, 1 assertion, 2 setup/runtime error.
// The same checks are collected by the repository's Node test suite.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import type {Page} from 'playwright-core';
import {TerminalMesh, withForegroundAgents, withoutSince} from './terminal-browser-lib.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const active: any, panes: any[], workspaceGroups: any[], projecting: boolean;
declare function addPane(id?: string): any;
declare function addTab(group: any, id?: string): any;
declare function closePane(p: any): void;
declare function setActive(p: any, persist?: boolean): void;
declare function setProjects(on: boolean): void;
declare function setExplorer(on: boolean): void;
declare function setManagement(on: boolean): void;
declare function setFlow(on: boolean): void;
declare function setAccount(on: boolean): void;
declare function openWeb(target: string): Promise<void>;
declare function refresh(): Promise<void>;
declare function find(id: string): any;

const mobile = {width: 390, height: 800};
const drawer = (p: Page) => p.evaluate(() => document.body.classList.contains('drawer'));
const focusedVisible = (p: Page) => p.evaluate(() => {
  const el = document.activeElement as HTMLElement;
  const r = el?.getBoundingClientRect();
  return el !== document.body && !!r?.width && !!r.height && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
});
async function actions(p: Page) {
  await p.locator('#btn-mobile-actions').click();
  await p.locator('#mobile-actions-sheet').waitFor({state: 'visible'});
}
type Point = {x: number; y: number; id?: number};
async function touchSequence(p: Page, points: Point[][], options: {cancel?: boolean; delay?: number; stepDelay?: number; beforeEnd?: () => Promise<void>} = {}) {
  const cdp = await p.context().newCDPSession(p);
  try {
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: points[0]});
    if (options.delay) await p.waitForTimeout(options.delay);
    for (const touchPoints of points.slice(1)) {
      await cdp.send('Input.dispatchTouchEvent', {type: touchPoints.length > 1 ? 'touchStart' : 'touchMove', touchPoints});
      if (options.stepDelay) await p.waitForTimeout(options.stepDelay);
    }
    await options.beforeEnd?.();
    await cdp.send('Input.dispatchTouchEvent', {type: options.cancel ? 'touchCancel' : 'touchEnd', touchPoints: []});
  } finally { await cdp.detach(); }
}
const leftSwipe = [[{x:20,y:300}],[{x:38,y:300}],[{x:60,y:300}],[{x:105,y:300}]];
const rightSwipe = [[{x:380,y:300}],[{x:362,y:300}],[{x:340,y:300}],[{x:295,y:300}]];
const checks: Record<string, (p: Page, mesh: TerminalMesh) => Promise<void>> = {
  'AC-1': async p => {
    await p.evaluate(() => { (window as any).__sent = []; active.send = (text: string) => (window as any).__sent.push(text); });
    await touchSequence(p, leftSwipe, {beforeEnd: async () => assert.equal(await drawer(p), false, 'release commits Sessions')});
    assert.equal(await drawer(p), true);
    assert.equal(await p.evaluate(() => active.id), 'swipe-a');
    await p.locator('#btn-close-sessions').click();
    assert.ok(await focusedVisible(p));
    await touchSequence(p, rightSwipe, {beforeEnd: async () => assert.equal(await p.locator('#mobile-panels-sheet').isVisible(), false, 'release commits Panes')});
    assert.ok(await p.locator('#mobile-panels-sheet').isVisible());
    assert.equal(await p.evaluate(() => projecting), false);
    await p.keyboard.press('Escape');
    assert.ok(await focusedVisible(p));
    assert.equal(await p.evaluate(() => active.id), 'swipe-a');
    assert.deepEqual(await p.evaluate(() => (window as any).__sent), []);
    await p.evaluate(() => new Promise<void>(resolve => active.term.write(Array.from({length: 150}, (_, i) => 'selectable row ' + i + '\r\n').join(''), resolve)));
    const viewport = p.locator('.pane.active .xterm-viewport');
    await p.evaluate(() => active.term.scrollToBottom());
    await p.waitForFunction(() => {
      const el = active.termEl.querySelector('.xterm-viewport');
      return el.scrollHeight > el.clientHeight && el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
    });
    const scrollBefore = await viewport.evaluate(el => el.scrollTop);
    let scrollAtRelease = 0;
    await touchSequence(p, [[{x:20,y:300}],[{x:32,y:312}],[{x:105,y:300}]], {stepDelay: 30, beforeEnd: async () => {
      assert.equal(await drawer(p), false, 'edge navigation commits on release');
      scrollAtRelease = await viewport.evaluate(el => el.scrollTop);
    }});
    assert.ok(scrollAtRelease < scrollBefore, JSON.stringify({scrollBefore, scrollAtRelease}));
    assert.equal(await drawer(p), true, 'small vertical movement does not cancel edge navigation');
    await p.waitForTimeout(250);
    assert.equal(await viewport.evaluate(el => el.scrollTop), scrollAtRelease,
      'opening Sessions does not continue terminal scroll momentum');
  },
  'AC-2': async p => {
    const invalid: [Point[][], {cancel?: boolean; delay?: number}][] = [
      [leftSwipe, {cancel: true}],
      [[...leftSwipe, [{x:105,y:300,id:0},{x:140,y:300,id:1}]], {}],
      [[[{x:20,y:300}],[{x:22,y:330}],[{x:160,y:331}]], {}],
      [[[{x:20,y:300}],[{x:48,y:300}]], {}],
      [leftSwipe, {delay: 550}],
    ];
    for (const [points, options] of invalid) {
      await touchSequence(p, points, options);
      assert.equal(await drawer(p), false, JSON.stringify({points, options}));
      assert.equal(await p.locator('#mobile-panels-sheet').isVisible(), false);
    }
    const input = await p.locator('#line-text').boundingBox();
    assert.ok(input);
    await touchSequence(p, [[{x:20,y:input.y+10}],[{x:105,y:input.y+10}]]);
    assert.equal(await drawer(p), false, 'control-origin');
  },
  'AC-3': async p => {
    await p.locator('#forge-watch-startup-notice').waitFor();
    const box = await p.locator('.pane.active .xterm-screen').boundingBox();
    assert.ok(box);
    const y = Math.ceil(box.y) + 24;
    await p.evaluate(() => new Promise<void>(resolve => active.term.write(Array.from({length: 150}, (_, i) => 'selectable row ' + i + '\r\n').join(''), resolve)));
    const before = await p.evaluate(() => active.term.buffer.active.viewportY);
    await touchSequence(p, [[{x:20,y}],[{x:20,y:y+50}],[{x:20,y:y+150}]]);
    await p.waitForFunction(y => active.term.buffer.active.viewportY < y, before, {timeout: 2000});
    assert.ok(await p.evaluate(() => active.term.buffer.active.viewportY) < before, 'vertical edge touch scrolls terminal');
    assert.equal(await drawer(p), false);
    await p.evaluate(() => active.stopGlide());
    const edgeBefore = await p.evaluate(() => active.term.buffer.active.viewportY);
    await touchSequence(p, [[{x:20,y}],[{x:45,y}],[{x:65,y}],[{x:66,y:y+30}],[{x:67,y:y+100}]]);
    await p.waitForFunction(y => active.term.buffer.active.viewportY < y, edgeBefore, {timeout: 2000});
    assert.ok(await p.evaluate(() => active.term.buffer.active.viewportY) < edgeBefore,
      'vertical movement after an edge-origin horizontal move scrolls the terminal');
    assert.equal(await drawer(p), false, 'vertical turn rejects the edge navigation gesture');
    await p.evaluate(() => active.stopGlide());
    await touchSequence(p, [[{x:box.x+25,y:box.y+10}]], {delay: 600});
    assert.ok(await p.evaluate(() => active.term.hasSelection()), 'prolonged touch selects terminal text');
    await touchSequence(p, leftSwipe);
    assert.equal(await drawer(p), false, 'selected text excludes navigation');
    await p.evaluate(() => active.term.clearSelection());
    // The parent-controlled primary surface negotiates horizontal touch before contact.
    await p.evaluate(() => setManagement(true));
    const surface = await p.evaluate(() => document.elementFromPoint(380, 300)?.outerHTML.slice(0, 500));
    await touchSequence(p, rightSwipe);
    assert.ok(await p.locator('#mobile-panels-sheet').isVisible(), 'page-controlled surface: ' + surface);
    await p.keyboard.press('Escape');
    await touchSequence(p, leftSwipe, {cancel:true});
    assert.equal(await drawer(p), false);
  },
  'AC-4': async (p, mesh) => {
    for (const view of ['projects','explorer','management','flow','account','sessions']) {
      await p.evaluate(view => {
        setProjects(false); setExplorer(false); setManagement(false); setFlow(false); setAccount(false);
        if(view==='projects') setProjects(true);
        if(view==='explorer') setExplorer(true);
        if(view==='management') setManagement(true);
        if(view==='flow') setFlow(true);
        if(view==='account') setAccount(true);
      }, view);
      const classes = await p.locator('body').getAttribute('class');
      await p.locator('#btn-mobile-panels').focus();
      await p.keyboard.press('Enter');
      await p.keyboard.press('Escape');
      assert.equal(await p.locator('body').getAttribute('class'), classes, view + ' remains on Panes dismissal');
      assert.ok(await focusedVisible(p));
      await p.locator('#btn-mobile-panels').tap();
      await p.locator('#mobile-panels-list .mobile-panel-row > button:first-child').first().tap();
      assert.ok(await p.locator('.pane.active').isVisible(), 'choosing pane reveals Sessions');
      await p.locator('#btn-menu').tap();
      assert.ok(await drawer(p));
      await p.locator('#btn-close-sessions').tap();
    }
    await p.evaluate(() => setAccount(true));
    await p.locator('#btn-menu').tap();
    assert.equal(await p.locator('body').evaluate(body => body.classList.contains('accounting')), false);
    assert.ok(await p.locator('#mobile-session-filters').isVisible());
    await p.locator('#btn-close-sessions').tap();
    await p.evaluate(() => setProjects(true));
    await p.locator('#btn-mobile-panels').tap();
    await p.locator('#mobile-add-panel').tap();
    assert.ok(await p.locator('.pane.active').isVisible(), 'adding from another mode returns to Sessions');
    assert.equal(await p.evaluate(() => projecting), false);
    await p.evaluate(() => closePane(active));
    const documentPath = path.join(mesh.home, 'navigation.html');
    fs.writeFileSync(documentPath, '<!doctype html><html><body style="margin:0;height:1000px"><label>Document input<input id="document-input"></label><p>Interactive document</p></body></html>');
    await p.evaluate(target => openWeb(target), documentPath);
    const frame = p.frameLocator('.pane.active iframe:not([hidden])');
    await frame.locator('#document-input').fill('document stays interactive');
    assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorX), 'contain',
      'an active document prevents horizontal edge gestures from navigating its enclosing tab');
    await touchSequence(p, leftSwipe);
    assert.equal(await drawer(p), false, 'iframe gestures are excluded');
    assert.equal(await p.evaluate(() => (window as any).__mobileAcceptanceDocument === true), true,
      'the enclosing tab remains on the original document after an iframe edge gesture');
    assert.equal(await frame.locator('#document-input').inputValue(), 'document stays interactive');
    await p.locator('#btn-mobile-panels').tap();
    await p.keyboard.press('Escape');
    assert.ok(await frame.locator('#document-input').isVisible());
    await p.locator('#btn-menu').tap();
    await p.locator('#btn-close-sessions').tap();
    assert.ok(await focusedVisible(p));
    // An empty pane retains the same entry points.
    await p.evaluate(() => { for (const pane of [...panes].slice(1)) closePane(pane); active.clear(); });
    await p.locator('#btn-menu').focus();
    await p.keyboard.press('Enter');
    assert.equal(await drawer(p), true);
    await p.locator('#btn-close-sessions').click();
    await p.locator('#btn-mobile-panels').tap();
    assert.ok(await p.locator('#mobile-panels-sheet').isVisible());
  },
  'AC-6': async p => {
    await p.evaluate(() => { const a=active; addPane('swipe-b'); setActive(a); });
    await actions(p);
    assert.equal(await p.evaluate(() => active.id), 'swipe-a');
    await p.keyboard.press('Escape');
    await p.locator('#btn-mobile-panels').click();
    await p.locator('#mobile-panels-list .mobile-panel-row > button:first-child').last().click();
    await actions(p);
    assert.equal(await p.evaluate(() => active.id), 'swipe-b');
    await p.keyboard.press('Escape');
    // The existing creation-time guard still rejects an Actions target replaced while open.
    // A real inventory refresh must preserve the fixture's Pi identity.
    await p.evaluate(() => refresh());
    assert.equal(await p.evaluate(() => find(active.id).agent?.type), 'pi');
    await actions(p);
    await p.evaluate(() => { find(active.id).created++; });
    await p.locator('[data-mobile-action=pi-scroll]').click();
    assert.equal(await p.evaluate(() => !!active.conn.piFullscreenScroll), false, 'stale session cannot enable recovery');
  },
  'AC-5': async p => {
    for (const width of [390, 760, 761, 1000]) {
      await p.setViewportSize({width, height: 800});
      const height = await p.locator('.bar').evaluate(el => el.getBoundingClientRect().height);
      assert.equal(height === 0, width <= 760, `toolbar at ${width}px`);
      if (width > 760) assert.ok(await p.locator('#btn-web').isVisible());
      else {
        assert.ok(await p.locator('#btn-menu').isVisible());
        assert.ok(await p.locator('#btn-mobile-panels').isVisible());
        assert.equal(await p.locator('#btn-menu').evaluate(el => !!el.closest('.bar')), false);
      }
    }
  },
  'AC-7': async p => {
    assert.equal(await p.locator('#btn-mobile-actions').evaluate(el => !!el.closest('.mobile-navigation')), true, 'Actions lives in the compact header');
    for (const how of ['Escape', 'Close']) {
      await actions(p);
      if (how === 'Escape') await p.keyboard.press('Escape');
      else await p.locator('#mobile-actions-sheet [value=cancel]').click();
      await p.locator('#mobile-actions-sheet').waitFor({state: 'hidden'});
      await p.waitForTimeout(50); // native dialog close is queued
      assert.equal(await p.evaluate(() => active.id), 'swipe-a');
      assert.ok(await focusedVisible(p), how + ' restores visible focus');
    }
  },
  'AC-8': async p => {
    await actions(p);
    await p.locator('[data-mobile-action=btn-web]').click();
    await p.locator('#dlg-web').waitFor({state: 'visible'});
    await p.waitForTimeout(50);
    assert.equal(await drawer(p), false);
    assert.ok(await p.evaluate(() => document.querySelector('#dlg-web')!.contains(document.activeElement)));
    await p.keyboard.press('Escape');
    await actions(p);
    await p.locator('[data-mobile-action=btn-projects]').click();
    await p.locator('#projects-return').waitFor({state: 'visible'});
    await p.waitForTimeout(50);
    assert.equal(await drawer(p), false);
    assert.equal(await p.evaluate(() => document.activeElement?.id), 'projects-return');
  },
  'AC-9': async (p, mesh) => {
    const strip = p.locator('.workspace-group.group-active .workspace-tabs');
    assert.equal(await strip.evaluate(el => el.getBoundingClientRect().height), 0, 'singleton has no strip height');
    const before = await p.locator('.pane.active .pane-body').boundingBox();
    await p.evaluate(() => { (window as any).__survivor = active; (window as any).__term = active.term; addTab(active.group, 'swipe-b'); });
    assert.ok(await strip.evaluate(el => el.getBoundingClientRect().height) >= 44);
    const second = await p.locator('.pane.active .pane-body').boundingBox();
    assert.ok(before!.height - second!.height >= 44, 'content uses reclaimed strip height');
    await p.locator('.workspace-group.group-active [aria-selected=true]').focus();
    await p.evaluate(() => closePane(active));
    assert.equal(await strip.evaluate(el => el.getBoundingClientRect().height), 0);
    assert.ok(await focusedVisible(p), 'closing to a singleton leaves visible focus');
    assert.ok(await p.evaluate(() => active === (window as any).__survivor && active.term === (window as any).__term));
    await p.evaluate(() => addPane('swipe-b'));
    await p.locator('#btn-mobile-panels').click();
    await p.locator('#mobile-panels-list .mobile-panel-row > button:first-child').first().click();
    assert.equal(await strip.evaluate(el => el.getBoundingClientRect().height), 0);
    assert.equal(await p.evaluate(() => workspaceGroups.length), 2);
    assert.ok(await p.locator('.pane.active').getAttribute('aria-label'), 'panel has a name independent of hidden tabs');
    assert.ok(await focusedVisible(p));
    const documentPath = path.join(mesh.home, 'singleton.md');
    fs.writeFileSync(documentPath, '# Singleton document\n');
    await p.evaluate(target => openWeb(target), documentPath);
    await p.locator('.pane.active iframe:not([hidden])').waitFor({state:'visible'});
    assert.equal(await strip.evaluate(el => el.getBoundingClientRect().height), 0, 'document singleton also hides strip');
    assert.ok(await p.locator('.pane.active').getAttribute('aria-label'));
  },
  'AC-10': async p => {
    await p.reload();
    await p.waitForFunction(() => active?.id === 'swipe-a');
    await p.evaluate(() => { (window as any).__survivor = active; });
    for (const width of [390, 760, 761, 1000, 390]) {
      await p.setViewportSize({width, height: 800});
      // Resize/media-query callbacks and browser focus removal settle at rendering.
      await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const strip = p.locator('.workspace-group.group-active .workspace-tabs');
      assert.equal(await strip.evaluate(el => el.getBoundingClientRect().height === 0), width <= 760);
      assert.equal(await p.locator('.workspace-group.group-active .workspace-tab-add').isVisible(), width > 760);
      if (width === 761) await p.locator('.workspace-group.group-active [role=tab]').focus();
      assert.ok(await p.evaluate(() => active === (window as any).__survivor));
    }
    assert.ok(await focusedVisible(p), 'shrinking a focused singleton tab preserves visible focus: ' + await p.evaluate(() => document.activeElement?.outerHTML.slice(0,500)));
    await p.locator('#btn-menu').click();
    assert.ok(await p.locator('#tab-live').isVisible());
    assert.ok(await p.locator('#tab-hist').isVisible());
  },
};

async function run(id: string) {
  if (!process.env.MESH_CHROMIUM) throw new Error('MESH_CHROMIUM is required for acceptance');
  const mesh = new TerminalMesh();
  try {
    await mesh.start({forgeWatchUnconfigured: id === 'AC-3'});
    await mesh.newShell('swipe-a');
    await mesh.newShell('swipe-b');
    const routes = id === 'AC-6' ? withForegroundAgents(new Map([['swipe-b', 'pi']])) : id === 'AC-3' ?
      async (page: Page) => {
        // The layout check needs a startup banner, independently of whether
        // this tree's forge backend chooses to report a missing credential.
        await page.route('**/api/sessions*', async route => {
          const response = await route.fetch({url: withoutSince(route.request().url())});
          const listing = await response.json();
          listing.forgeWatch = {enabled: false, startupNotice: 'credentials-missing'};
          await route.fulfill({response, json: listing});
        });
      } : undefined;
    const page = await mesh.openPage('swipe-a', mobile, undefined, undefined, {phone: true, routes});
    await page.evaluate(() => { (window as any).__mobileAcceptanceDocument = true; });
    let mainNavigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) mainNavigations++; });
    try { await checks[id]!(page, mesh); }
    catch (error) {
      if (error instanceof Error) {
        const sameDocument = await page.evaluate(() => (window as any).__mobileAcceptanceDocument === true).catch(() => null);
        console.error(JSON.stringify({check: id, mainFrameNavigationEvents: mainNavigations, originalDocumentRetained: sameDocument}));
        error.message += `\nMain-frame navigation events: ${mainNavigations}; original document retained: ${sameDocument}`;
      }
      throw error;
    }
  } finally { await mesh.stop(); }
}
const selected = process.argv[2];
if (selected && !process.env.NODE_TEST_CONTEXT) {
  // Child-process startup emits errors outside the awaited fixture promise.
  // Direct acceptance distinguishes these runtime errors from an assertion.
  process.once('uncaughtException', error => { console.error(error); process.exit(2); });
  if (!checks[selected]) { console.error(`Unknown acceptance check: ${selected}`); process.exitCode = 2; }
  else try { await run(selected); console.log(`${selected}: PASS`); }
  catch (error) { console.error(error); process.exitCode = error instanceof assert.AssertionError ? 1 : 2; }
} else {
  for (const id of Object.keys(checks)) test(`mobile navigation ${id}`, {timeout: 60000, skip: !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER}, () => run(id));
}
