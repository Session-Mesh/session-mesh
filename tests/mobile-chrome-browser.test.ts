// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The phone-only navigation keeps session selection primary and labels global actions.
// Replaces tests/browser/test_mobile_chrome.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
import assert from 'node:assert/strict';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import type {Browser, BrowserContext, Page} from 'playwright-core';
import {closeContexts, gotoOk, launchBrowser, ownerPost, signedContext, skip, ui} from './browser-fixtures/batch2-support.ts';
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';
import {TerminalMesh} from './terminal-browser-lib.ts';

// app.js script-scope bindings, used inside page functions (the interface's policy refuses string expressions).
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const data: any;
declare const active: any;
declare const panes: any[];
declare const fontSize: number;
declare function addPane(id: string): void;
declare function setActive(pane: unknown): void;
declare function $(selector: string): HTMLElement;

const PHONE = {viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true};

describe('mobile chrome', {skip}, () => {
  let mesh: TerminalMesh;
  let browser: Browser;
  let context: BrowserContext;
  let phone: Page;
  const extra: BrowserContext[] = [];
  // A fresh mesh per test, as the Python fixture gave: persisted layout and session state never leaks into the next test.
  before(async () => { browser = await launchBrowser(); });
  after(async () => { await browser?.close(); });
  beforeEach(async () => { mesh = new TerminalMesh(); await mesh.start(); });
  beforeEach(async () => {
    context = await signedContext(browser, mesh, PHONE);
    phone = await context.newPage();
    await gotoOk(phone, `${mesh.base}/`);
    await phone.waitForFunction(() => typeof data !== 'undefined');
  });
  afterEach(async () => {
    await closeContexts([context, ...extra.splice(0)]);
    await mesh.stop();
  });

  const button = (name: string, exact = false) => phone.getByRole('button', {name, exact});

  test('phone chrome has large labelled primary actions and no horizontal overflow', async () => {
    assert.equal(await button(ui('bar.sessions'), true).count(), 1);
    assert.equal(await phone.locator('#side').evaluate(el => (el as HTMLElement).inert), true);
    await phone.locator('#btn-menu').click();
    assert.equal(await button(ui('mobile.actions'), true).count(), 1);
    assert.ok(await phone.locator('#btn-menu').evaluate(e => e.getBoundingClientRect().height) >= 44);
    assert.ok(await phone.locator('#btn-mobile-actions').evaluate(e => e.getBoundingClientRect().height) >= 44);
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  test('the sessions button reports and toggles the existing drawer', async () => {
    const sessions = button(ui('bar.sessions'), true);
    assert.equal(await sessions.getAttribute('aria-controls'), 'side');
    assert.equal(await sessions.getAttribute('aria-expanded'), 'false');
    await sessions.click();
    await phone.waitForFunction(() => document.body.classList.contains('drawer'));
    assert.equal(await sessions.getAttribute('aria-expanded'), 'true');
    await phone.waitForFunction(() => getComputedStyle(document.querySelector('#side')!).transform === 'none');
    const box = await sessions.boundingBox();
    assert.ok(box !== null);
    const hit = await phone.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.id, [box.x + box.width / 2, box.y + box.height / 2]);
    assert.equal(hit, 'btn-menu');
    await sessions.click();
    await phone.waitForFunction(() => !document.body.classList.contains('drawer'));
    assert.equal(await sessions.getAttribute('aria-expanded'), 'false');
  });

  test('the actions sheet closes on Escape and on an outside tap, and restores focus', async () => {
    const actions = button(ui('mobile.actions'), true);
    await openMobileActions(phone);
    const sheet = phone.locator('#mobile-actions-sheet');
    await sheet.waitFor({state: 'visible'});
    assert.equal(await actions.getAttribute('aria-expanded'), 'true');
    await phone.keyboard.press('Escape');
    await sheet.waitFor({state: 'hidden'});
    assert.equal(await actions.getAttribute('aria-expanded'), 'false');
    assert.equal(await phone.evaluate(() => document.activeElement === $('#btn-mobile-actions')), true);

    await openMobileActions(phone);
    const box = await sheet.boundingBox();
    assert.ok(box !== null);
    await phone.mouse.click(box.x + 4, box.y + 4);
    await sheet.waitFor({state: 'hidden'});
    assert.equal(await phone.evaluate(() => document.activeElement === $('#btn-mobile-actions')), true);
  });

  test('sheet actions delegate to the existing font, page and explorer controls', async () => {
    await openMobileActions(phone);
    const before = await phone.evaluate(() => fontSize);
    await button(ui('mobile.fontUp')).click();
    assert.equal(await phone.evaluate(() => fontSize), before + 1);

    await openMobileActions(phone);
    await button(ui('mobile.web')).click();
    await phone.locator('#dlg-web').waitFor({state: 'visible'});
    await phone.locator('#dlg-web').press('Escape');

    await openMobileActions(phone);
    await button(ui('mobile.explore')).click();
    await phone.waitForFunction(() => document.body.classList.contains('exploring'));
  });

  test('the actions sheet exposes the explicit Codex scrollback recovery', async () => {
    await ownerPost(mesh, '/api/new', {preset: 'shell', cwd: mesh.home, name: 'shell-scroll'});
    await ownerPost(mesh, '/api/new', {preset: 'shell', cwd: mesh.home, name: 'codex-scroll'});
    // The Python test edited data.mesh in the page; the page's own polling replaces it with the server's listing, so
    // the same two facts (a known Codex session; the agent in the foreground) are put in the listing it receives.
    // Both sessions stay known Codex sessions; only codex-scroll has the agent in the foreground.
    await phone.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      const body = await response.json();
      for (const row of body.mesh ?? []) {
        if (row.id === 'shell-scroll') { row.known_agent = 'codex'; row.agent = null; }
        if (row.id === 'codex-scroll') { row.known_agent = 'codex'; row.agent = {type: 'codex', foreground: true}; }
      }
      await route.fulfill({response, json: body});
    });
    await phone.reload();
    await phone.waitForFunction(() => data?.mesh?.some((s: any) => s.id === 'codex-scroll'));
    await phone.evaluate(() => active.show('shell-scroll'));
    await phone.waitForFunction(() => active?.id === 'shell-scroll');
    await phone.waitForFunction(() => data.mesh.find((s: any) => s.id === 'shell-scroll').known_agent === 'codex');
    await phone.evaluate(() => active.header());
    assert.equal(await phone.locator('#mobile-raw-scrollback').isHidden(), true);

    await phone.evaluate(() => {
      addPane('codex-scroll');
      active.header();
      const shell = panes.find(pane => pane.id === 'shell-scroll');
      const sent: {shell: string[]; codex: string[]} = {shell: [], codex: []};
      (window as any).__rawScrollCommand = sent;
      shell.send = (value: string) => sent.shell.push(value);
      active.send = (value: string) => sent.codex.push(value);
    });
    await phone.waitForFunction(() => active?.id === 'codex-scroll' && panes.length === 2);
    await openMobileActions(phone);
    const enable = button(ui('mobile.rawScrollback'));
    assert.equal(await enable.isVisible(), true);
    await enable.click();
    assert.deepEqual(await phone.evaluate(() => (window as any).__rawScrollCommand), {shell: [], codex: ['/raw on\r']});
  });

  test('the interrupt key is kept away from the send button', async () => {
    await ownerPost(mesh, '/api/new', {preset: 'shell', cwd: mesh.home, name: 'safe-keys'});
    await phone.reload();
    await phone.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'safe-keys'));
    await phone.evaluate(() => active.show('safe-keys'));
    await phone.waitForFunction(() => active?.id === 'safe-keys' && !(document.querySelector('#keys') as HTMLElement).hidden);
    assert.equal(await phone.locator('#keys').isVisible(), false);
    await phone.locator('#line-keys').tap();
    await phone.evaluate(() => document.fonts.ready);
    assert.equal(await phone.evaluate(() => {
      const selected = active;
      const keys = document.querySelector('#keys') as HTMLElement;
      keys.scrollLeft = keys.scrollWidth;
      setActive(null);
      setActive(selected);
      return keys.scrollLeft === 0;
    }), true);
    assert.equal(await phone.locator('#keys').isVisible(), false);
    await phone.locator('#line-keys').tap();
    assert.equal(await phone.locator('#keys').evaluate(el => el.scrollLeft), 0,
      'reopening after a pane switch reveals the safe segment');
    await phone.locator('#keys').evaluate(el => { el.scrollLeft = el.scrollWidth; });
    await phone.locator('#line-keys').tap();
    assert.equal(await phone.locator('#keys').isVisible(), false);
    await phone.locator('#line-keys').tap();
    const placement = await phone.evaluate(async () => {
      const keys = document.querySelector('#keys') as HTMLElement;
      const key = keys.querySelector('[data-k="cc"]') as HTMLElement;
      const segments = keys.querySelectorAll('.key-segment');
      const initial = key.getBoundingClientRect();
      const initialScrollLeft = keys.scrollLeft;
      keys.scrollLeft = key.offsetLeft - keys.offsetLeft;
      await new Promise(requestAnimationFrame);
      const interrupt = key.getBoundingClientRect();
      const send = document.querySelector('#line button[type="submit"]')!.getBoundingClientRect();
      return {
        initiallyOffscreen: initial.left >= innerWidth,
        initialLeft: initial.left,
        initialScrollLeft,
        viewportWidth: innerWidth,
        twoSegments: segments.length === 2,
        interruptInSecondSegment: key.closest('.key-segment') === segments[1],
        visibleAfterSwipe: interrupt.left >= 0 && interrupt.right <= innerWidth,
        distance: Math.hypot(interrupt.x + interrupt.width / 2 - (send.x + send.width / 2),
          interrupt.y + interrupt.height / 2 - (send.y + send.height / 2)),
      };
    });
    assert.ok(placement.twoSegments);
    assert.ok(placement.interruptInSecondSegment);
    assert.equal(placement.initialScrollLeft, 0, 'manually reopening the bar also resets the strip');
    assert.ok(placement.initiallyOffscreen, JSON.stringify(placement));
    assert.ok(placement.visibleAfterSwipe);
    assert.ok(placement.distance >= 160);
  });

  test('swiping the key strip does not send the touched key', async () => {
    await ownerPost(mesh, '/api/new', {preset: 'shell', cwd: mesh.home, name: 'safe-swipe'});
    await phone.reload();
    await phone.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'safe-swipe'));
    await phone.evaluate(() => active.show('safe-swipe'));
    await phone.waitForFunction(() => active?.id === 'safe-swipe' && !(document.querySelector('#keys') as HTMLElement).hidden);
    await phone.locator('#line-keys').tap();
    await phone.evaluate(() => {
      const swiped: string[] = [];
      (window as any).__swipeKeys = swiped;
      active.send = (value: string) => swiped.push(value);
    });
    const keys = await phone.locator('#keys').boundingBox();
    assert.ok(keys !== null);
    const y = keys.y + keys.height / 2;
    const cdp = await phone.context().newCDPSession(phone);
    try {
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: 330, y}]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: 80, y}]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    } finally {
      await cdp.detach();
    }
    await phone.waitForFunction(() => (document.querySelector('#keys') as HTMLElement).scrollLeft > 0);
    assert.deepEqual(await phone.evaluate(() => (window as any).__swipeKeys), []);

    await phone.locator('#keys [data-k="right"]').click();
    assert.deepEqual(await phone.evaluate(() => (window as any).__swipeKeys), ['\u001b[C']);
  });

  test('the desktop retains its top bar and hides the phone actions', async () => {
    const desktop = await signedContext(browser, mesh, {viewport: {width: 1000, height: 700}});
    extra.push(desktop);
    const tab = await desktop.newPage();
    await gotoOk(tab, `${mesh.base}/`);
    assert.equal(await tab.getByRole('button', {name: ui('bar.web').split(' ').slice(1).join(' ')}).isVisible(), true);
    assert.equal(await tab.getByRole('button', {name: ui('bar.explore').split(' ').slice(1).join(' ')}).isVisible(), true);
    assert.equal(await tab.locator('#btn-mobile-actions').isHidden(), true);
  });
});
