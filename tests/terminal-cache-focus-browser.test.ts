// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Synthetic page-cache transitions exercise the shipped page with fake local sockets,
// not actual browser BFCache eligibility or a running PTY host.
import assert from 'node:assert/strict';
import {test, harness} from '../checks/dictation-browser-fixture.ts';
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;
declare function localOpenTerminal(...args: any[]): any;
declare function openTerminalHandle(...args: any[]): any;

for (const choice of ['unchanged', 'filter', 'filter-then-body']) test(`cached terminal focus respects ${choice}`, async () => {
  await harness(async page => {
    await page.locator('.pane.active .xterm-helper-textarea').focus();
    await page.evaluate(() => {
      const w = window as any;
      w.heldOpen = []; w.originalOpen = openTerminalHandle;
      openTerminalHandle = (name: any, size: any, observer: any) => {
        const wrapped = {...observer};
        for (const key of ['opened', 'bytes', 'replayGeometry', 'ptySize'])
          wrapped[key] = (...args: any[]) => w.heldOpen.push(() => observer[key]?.(...args));
        return w.originalOpen(name, size, wrapped);
      };
      window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
      window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
    });
    await page.waitForFunction(() => (window as any).heldOpen.length >= 2);
    if (choice !== 'unchanged') {await page.locator('#filter').focus(); await page.keyboard.type('search');}
    if (choice === 'filter-then-body') await page.locator('#filter').blur();
    await page.evaluate(() => {
      const w = window as any;
      openTerminalHandle = w.originalOpen;
      for (const run of w.heldOpen.splice(0)) run();
    });
    await page.waitForFunction(() => !active.conn.replayPending && !active.conn.replaying && !active.conn.draining);
    assert.equal(await page.evaluate(() => document.activeElement === active.term.textarea), choice === 'unchanged');
    if (choice === 'filter') {
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'filter');
      await page.evaluate(() => {
        const w = window as any, ws = localTerminalSockets.get(active.conn.terminal), send = ws.send.bind(ws);
        w.sent = [];
        ws.send = (data: any) => {if (typeof data !== 'string') w.sent.push(new TextDecoder().decode(data)); send(data);};
      });
      await page.keyboard.type('z');
      assert.equal(await page.locator('#filter').inputValue(), 'searchz');
      assert.deepEqual(await page.evaluate(() => (window as any).sent), [], 'filter keys never reach the PTY');
    }
  }, false, 'en');
});

test('cache focus intent starts before the resume inventory settles', async () => {
  await harness(async (page, api) => {
    await page.locator('.pane.active .xterm-helper-textarea').focus();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const seen = new Promise<void>(resolve => {entered = resolve;});
    await page.route('**/api/sessions', async route => {
      entered(); await gate; await route.fulfill({json: api.inventory});
    });
    try {
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
        window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
      });
      await seen;
      await page.locator('#filter').focus();
      await page.keyboard.type('search');
      release();
      await page.waitForFunction(() => active.conn?.terminal?.isOpen() && !active.conn.replayPending && !active.conn.replaying && !active.conn.draining);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'filter');
      assert.equal(await page.locator('#filter').inputValue(), 'search');
    } finally {release(); await page.unrouteAll({behavior: 'wait'});}
  }, false, 'en');
});

test('a cancelled unconfirmed cache restore releases terminal focus', async () => {
  await harness(async page => {
    await page.routeWebSocket('**/ws/A**', socket => {socket.onMessage(() => {});});
    await page.locator('.pane.active .xterm-helper-textarea').focus();
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
      window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
    });
    await page.waitForFunction(() => active.conn?.cacheRestore && active.conn.terminal?.isOpen());
    await page.locator('.pane.active .xterm-helper-textarea').focus();
    await page.evaluate(() => active.cancelCachedRestore(active.conn));
    assert.equal(await page.evaluate(() => active.conn), null);
    assert.notEqual(await page.evaluate(() => document.activeElement === active.term.textarea), true);
  }, false, 'en');
});

test('pending session selection focuses its terminal unless a newer header control owns focus', async () => {
  await harness(async page => {
    await page.evaluate(() => {
      const state = {held: [] as (() => void)[], opened: '', releasing: false};
      (window as any).selectionFocus = state;
      const original = localOpenTerminal;
      localOpenTerminal = (spec: any, events: any) => {
        const wrapped: any = {};
        for (const [kind, callback] of Object.entries(events)) wrapped[kind] = (...args: any[]) => {
          if (state.releasing) return (callback as any)(...args);
          state.held.push(() => (callback as any)(...args));
          if (kind === 'opened') state.opened = spec.name;
        };
        return original(spec, wrapped);
      };
    });
    for (const [session, newerHeaderFocus] of [['B', false], ['C', true]] as const) {
      await page.locator(`#list .item[data-id="${session}"]:not(.todo .item, .pin-row .item)`).click();
      await page.waitForFunction(session => (window as any).selectionFocus.opened === session
        && active.id === session && active.conn.focusRequested === true, session);
      const header = page.locator('.pane.active [data-act="more"]');
      if (newerHeaderFocus) {
        await header.focus();
        assert.equal(await header.evaluate(element => element === document.activeElement), true);
      }
      await page.evaluate(() => {
        const state = (window as any).selectionFocus;
        state.releasing = true;
        for (const run of state.held.splice(0)) run();
      });
      await page.waitForFunction(() => active.conn?.terminal?.isOpen()
        && !active.conn.focusRequested && !active.conn.replaying && !active.conn.draining);
      if (newerHeaderFocus) {
        assert.equal(await header.evaluate(element => element === document.activeElement), true,
          'terminal-open completion preserves the newer explicit header focus');
        await page.keyboard.press('Enter');
        await page.locator('.pane.active [role="menu"]').waitFor({state: 'visible'});
      } else {
        assert.equal(await page.evaluate(() => document.activeElement === active.term.textarea), true,
          'without a newer focus choice, the selected terminal is ready for input');
      }
      await page.evaluate(() => { (window as any).selectionFocus.releasing = false; });
    }
  }, false, 'en', {rows: 24, cols: 80}, {viewport: {width: 1440, height: 900}});
});
