// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The "down arrow" button floating over the terminal: shown only while the normal buffer is
// scrolled away from its end, it jumps back to the bottom, and it never covers the phone's input
// line, key bar or the terminal's scrollbar strip. Replaces tests/browser/test_scroll_bottom_button.py.
// Needs a Chromium (MESH_CHROMIUM=<path>) and the native PTY host (MESH_PTYHOST_CMD); skipped
// without a Chromium (MESH_REQUIRE_BROWSER=1 makes the absence a failure).
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {TerminalMesh} from './terminal-browser-lib.ts';
import {ALTERNATE, Finger, FLOOD, PHONE, DESKTOP, PRINTING, box, plainShell, uniqueName, ui, type Box} from './browser-fixtures/batch1-terminal.ts';
import {witnessStatus} from './alt-screen-witness-lib.ts';

const skip = !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;

// Script-scope bindings of static/app.js and the helpers installed by `installHelpers`.
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;
declare const data: any;
declare const sbAtBottom: () => boolean;
declare const sbShown: () => boolean;
declare const sbReady: () => boolean;
declare const sbInitialized: () => boolean;

const BUTTON = '.pane.active .to-bottom';
const mesh = new TerminalMesh(plainShell());
const LONG_ALTERNATE = `exec node '${path.resolve(import.meta.dirname, 'fixtures/alt-screen-witness.mjs')}' long top\r`;

/** Predicates of the page, shared by the tests (they run in the page, so they cannot close over this file). */
const installHelpers = (): void => {
  const w = window as any;
  w.sbAtBottom = () => { const b = active.term.buffer.active; return b.viewportY === b.baseY; };
  w.sbShown = () => document.querySelector('.pane.active .to-bottom')!.classList.contains('on');
  w.sbReady = () => active.term.buffer.active.length > active.term.rows + 100;
  w.sbInitialized = () => active?.conn?.autoRedraw === null && active?.conn?.initialFollow === null && w.sbAtBottom();
};

type Opened = {page: Page; finger: Finger; name: string};
const contexts: Page[] = [];

/** One page on a fresh session in which `command` has run until the buffer is deep enough (or `alternate`). */
async function openMesh(command: string, phone: boolean, ready: 'flood' | 'alternate' = 'flood'): Promise<Opened> {
  const name = uniqueName('stb');
  await mesh.newShell(name);
  const page = await mesh.signIn(phone ? PHONE : DESKTOP, installHelpers, undefined, {phone});
  contexts.push(page);
  const item = `#list .item[data-id="${name}"]:not(.todo .item, .pin-row .item)`;
  if (phone) {
    // The sidebar is drawn on the frame after a listing is applied: wait for the drawn row.
    await page.waitForFunction(selector => document.querySelector(selector) !== null, item, {timeout: 10000});
    await page.evaluate(selector => (document.querySelector(selector) as HTMLElement).click(), item);
  } else {
    await page.click(item);
  }
  await page.waitForFunction(name => {
    const c = active?.conn;
    return c?.name === name && c.terminal?.isOpen() && c.terminal.isBound(c.name, c.created)
      && !c.replayPending && !c.replaying && !c.draining && !c.v2AwaitingCapability;
  }, name, {timeout: 10000});
  await page.evaluate(command => active.send(command), command);
  if (ready === 'alternate') await page.waitForFunction(() => active.term.buffer.active.type === 'alternate', undefined, {timeout: 10000});
  else await page.waitForFunction(() => sbReady(), undefined, {timeout: 10000});
  await page.waitForTimeout(300);
  return {page, finger: await Finger.on(page), name};
}

const atBottom = (page: Page): Promise<boolean> => page.evaluate(() => sbAtBottom());
const shown = (page: Page): Promise<boolean> => page.evaluate(() => sbShown());
const waitShown = (page: Page): Promise<unknown> => page.waitForFunction(() => sbShown(), undefined, {timeout: 3000});
const waitBottomHidden = (page: Page): Promise<unknown> =>
  page.waitForFunction(() => sbAtBottom() && !sbShown(), undefined, {timeout: 3000});
const waitInitialized = (page: Page): Promise<unknown> =>
  page.waitForFunction(() => sbInitialized(), undefined, {timeout: 10000});

const scrollState = (page: Page) => page.evaluate(() => {
  const buffer = active.term.buffer.active;
  return {viewportY: buffer.viewportY, baseY: buffer.baseY,
    scrollTop: document.querySelector('.pane.active .xterm-viewport')?.scrollTop, holdTimer: active.holdTimer};
});

/** A real terminal touch path after responsive header layout. */
async function screenDownBounds(page: Page): Promise<[number, number, number]> {
  const screen = await box(page, '.pane.active .xterm-screen');
  const x = (screen.left + screen.right) / 2;
  const y0 = screen.top + 24;
  const y1 = Math.min(screen.bottom - 24, y0 + 300);
  assert.ok(y1 - y0 >= 100, JSON.stringify(screen));
  return [x, y0, y1];
}

async function swipeScreenDown({page, finger}: Opened, steps = 12, pause = 16): Promise<void> {
  const [x, y0, y1] = await screenDownBounds(page);
  await finger.swipe(x, y0, y1, steps, pause);
}

const overlaps = (a: Box, b: Box): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const centre = (b: Box): [number, number] => [(b.left + b.right) / 2, (b.top + b.bottom) / 2];

/** The follow call counter the attach tests watch, then a detach and a new show of the session. */
const reattachCountingFollows = (page: Page, name: string): Promise<void> => page.evaluate(name => {
  const follow = active.term.scrollToBottom.bind(active.term);
  (window as any).initialFollowCalls = 0;
  active.term.scrollToBottom = () => { (window as any).initialFollowCalls++; return follow(); };
  active.detach();
  active.show(name);
}, name);

/** Describe a failed readiness wait with fixed categories only: never a console message, URL query or body. */
export type Evidence = {appStatus: number | string; appFailed: boolean; pageError: boolean};
export async function waitForInventory(tab: {url(): string; waitForFunction(fn: () => boolean, arg: undefined, options: {timeout: number}): Promise<unknown>;
  evaluate(fn: () => boolean): Promise<boolean>}, origin: string, evidence: Evidence): Promise<void> {
  try {
    await tab.waitForFunction(() => typeof data !== 'undefined' && data?.mesh?.length >= 1, undefined, {timeout: 10000});
  } catch {
    const location = new URL(tab.url());
    const expected = new URL(origin);
    let route = 'other';
    if (location.protocol === expected.protocol && location.host === expected.host)
      route = ['/', '/login', '/id/login'].includes(location.pathname) ? location.pathname : 'other';
    let binding = 'unknown';
    try {
      const present = await Promise.race([tab.evaluate(() => typeof data !== 'undefined'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 1000))]);
      binding = present === true ? 'present' : present === false ? 'absent' : 'unknown';
    } catch { /* the binding stays unknown */ }
    throw new Error(`mesh inventory unavailable: route=${route} app_status=${evidence.appStatus} `
      + `app_failed=${evidence.appFailed ? 'True' : 'False'} page_error=${evidence.pageError ? 'True' : 'False'} binding=${binding}`);
  }
}

describe('the scroll-to-bottom button in real Chromium', {skip}, () => {
  before(() => mesh.start());
  after(async () => { await mesh.stop(); });

  // Each test closes its own pages in `finally` through this wrapper.
  const scenario = (command: string, phone: boolean, body: (opened: Opened) => Promise<void>,
    ready: 'flood' | 'alternate' = 'flood') => async (): Promise<void> => {
    const opened = await openMesh(command, phone, ready);
    try { await body(opened); } finally { await opened.page.context().close(); }
  };

  test('an inventory wait accepts a delayed binding without a reference error', async () => {
    // Synthetic delayed binding, not evidence that a normal page load races.
    const context = await (mesh as any).browser.newContext();
    try {
      const page = await context.newPage();
      await page.setContent('<script>setTimeout(() => { window.data = {mesh: [{}]}; }, 100)</script>');
      await page.waitForFunction(() => typeof data !== 'undefined' && data?.mesh?.length >= 1, undefined, {timeout: 10000});
      assert.equal(await page.evaluate(() => data.mesh.length), 1);
    } finally { await context.close(); }
  });

  test('an inventory failure reports only fixed readiness categories', async () => {
    const failed = {
      url: () => 'https://mesh.example/login?SENTINEL-PRIVATE',
      waitForFunction: async () => { throw new Error('SENTINEL-PRIVATE error and stack'); },
      evaluate: async () => false,
    };
    await assert.rejects(waitForInventory(failed, 'https://mesh.example', {appStatus: 404, appFailed: true, pageError: true}),
      (error: Error) => {
        assert.equal(error.message, 'mesh inventory unavailable: route=/login app_status=404 '
          + 'app_failed=True page_error=True binding=absent');
        assert.ok(!error.message.includes('SENTINEL'));
        return true;
      });
  });

  test('hidden at the bottom', scenario(FLOOD, false, async ({page}) => {
    assert.ok(await atBottom(page));
    assert.ok(!await shown(page));
    assert.equal(await page.evaluate(selector => getComputedStyle(document.querySelector(selector)!).visibility, BUTTON), 'hidden');
  }));

  test('reopening a session anchors its replayed output at the bottom', scenario(FLOOD, false, async ({page, name}) => {
    // The common PWA path is a reload/restored workspace. Its terminal must attach to the existing
    // pty replay at the latest visible output, not retain a browser scroll position from the prior page.
    await page.reload();
    await page.waitForFunction(name => data?.mesh?.some((s: {id: string}) => s.id === name), name, {timeout: 10000});
    await page.waitForFunction(name => active?.conn?.name === name && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, name, {timeout: 10000});
    await page.waitForFunction(() => sbReady(), undefined, {timeout: 10000});
    await page.waitForTimeout(400);   // replay and its automatic redraw have settled
    assert.ok(await atBottom(page));
    assert.ok(!await shown(page));
  }));

  test('an attach explicitly follows the end after its replay is quiet', scenario(FLOOD, true, async ({page, name}) => {
    // xterm normally follows a write, but reconnect/replay and a fit race can leave its viewport on a
    // retained intermediate row. The Mesh owns that initial navigation decision, so assert the explicit
    // final anchor rather than relying on xterm's incidental write behaviour.
    await reattachCountingFollows(page, name);
    await page.waitForFunction(name => active?.conn?.name === name && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, name, {timeout: 10000});
    await page.waitForFunction(() => sbReady(), undefined, {timeout: 10000});
    await page.waitForFunction(() => (window as any).initialFollowCalls > 0, undefined, {timeout: 3000});
    assert.ok(await atBottom(page));
    assert.ok(!await shown(page));
  }));

  test('a phone tap does not cancel a fresh attachment anchor', scenario(FLOOD, true, async ({page, finger, name}) => {
    // Focusing the phone input is not a request to read terminal history.
    await reattachCountingFollows(page, name);
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
    await page.waitForFunction(() => active?.conn?.initialFollow != null, undefined, {timeout: 3000});
    const [x, y] = centre(await box(page, '.pane.active .xterm-screen'));
    await finger.touch('touchStart', x, y);
    await finger.touch('touchEnd', x, y);
    await page.waitForFunction(() => (window as any).initialFollowCalls > 0, undefined, {timeout: 3000});
    assert.ok(await atBottom(page));
  }));

  test('a phone touch jitter does not cancel a fresh attachment anchor', scenario(FLOOD, true, async ({page, finger, name}) => {
    // Sub-slop touch settling is still a tap, not a history gesture.
    await reattachCountingFollows(page, name);
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 10000});
    await page.waitForFunction(() => active?.conn?.initialFollow != null, undefined, {timeout: 3000});
    const [x, y] = centre(await box(page, '.pane.active .xterm-screen'));
    await finger.touch('touchStart', x, y);
    await finger.touch('touchMove', x, y + 2);   // below TOUCH_SLOP_PX
    await finger.touch('touchEnd', x, y + 2);
    await page.waitForFunction(() => (window as any).initialFollowCalls > 0, undefined, {timeout: 3000});
    assert.ok(await atBottom(page));
  }));

  for (const [label, phone] of [['desktop', false], ['phone', true]] as const) {
    // An attach/layout race is not a user's request to read older output. xterm deliberately keeps a
    // viewport that it believes the user scrolled; Mesh must instead retain the user's intent: a freshly
    // attached terminal follows later output even if left a few rows behind by a replay or fit race.
    test(`new output recovers from an attachment viewport drift when no one scrolled history (${label})`,
      scenario(FLOOD, phone, async ({page}) => {
        await waitInitialized(page);
        await page.evaluate(() => active.term.scrollLines(-40));   // model the xterm race, not a user gesture
        assert.ok(!await atBottom(page));
        await page.evaluate(() => localTerminalSockets.get(active.conn.terminal).onmessage({data: new TextEncoder().encode('late-replay-byte\r\n').buffer}));
        await page.waitForFunction(() => sbAtBottom(), undefined, {timeout: 3000});
        assert.ok(!await shown(page));
      }));

    // A logical return to the end cannot leave a stale actionable arrow. scrollToBottom changes xterm's
    // logical position synchronously, while the indicator refresh is deferred to rAF: a packet can be
    // parsed before that frame, and the visible control must already agree with the live viewport.
    test(`a programmatic live follow clears the bottom indicator in the same task (${label})`,
      scenario(FLOOD, phone, async ({page}) => {
        await waitInitialized(page);
        await page.evaluate(() => active.term.scrollLines(-40));
        await waitShown(page);
        await page.evaluate(() => {
          const follow = active.followLiveOutput.bind(active);
          active.followLiveOutput = (...args: unknown[]) => {
            const followed = follow(...args);
            // The microtask runs after the complete onWriteParsed subscriber, but before the pending
            // animation frame that used to repair the button.
            queueMicrotask(() => {
              const b = active.term.buffer.active;
              (window as any).sameTaskFollowState = {
                atBottom: b.viewportY === b.baseY,
                shown: document.querySelector('.pane.active .to-bottom')!.classList.contains('on'),
                viewportY: b.viewportY, baseY: b.baseY};
              active.followLiveOutput = follow;
            });
            return followed;
          };
          localTerminalSockets.get(active.conn.terminal).onmessage({data: new TextEncoder().encode('same-task-follow\r\n').buffer});
        });
        await page.waitForFunction(() => (window as any).sameTaskFollowState != null, undefined, {timeout: 3000});
        const state = await page.evaluate(() => (window as any).sameTaskFollowState);
        assert.ok(state.atBottom, JSON.stringify(state));
        assert.ok(!state.shown, JSON.stringify(state));
      }));
  }

  test('phone fit, reset, replay and a queued refit keep a finite viewport', scenario(FLOOD, true, async ({page}) => {
    // Narrow the attach failure to xterm's fit/reset/write boundary: no WebSocket replay or Mesh
    // initial-follow timer; xterm must retain a valid scroll offset through the same mobile layout sequence.
    const state = await page.evaluate(async () => {
      const pane = active, term = pane.term;
      pane.detach();
      pane.termEl.hidden = false;
      pane.fit.fit();
      term.reset();
      const replay = Array.from({length: 360}, (_, n) => `replay-${n} ${'x'.repeat(70)}\r\n`).join('');
      await new Promise<void>(done => term.write(replay, done));
      await new Promise<void>(done => requestAnimationFrame(() => { pane.refit(); done(); }));
      await new Promise(requestAnimationFrame);
      term.scrollToBottom();
      const b = term.buffer.active;
      return {viewportY: b.viewportY, baseY: b.baseY, length: b.length, rows: term.rows};
    });
    assert.ok(state.length > state.rows);
    assert.ok(Number.isInteger(state.viewportY), JSON.stringify(state));
    assert.equal(state.viewportY, state.baseY, JSON.stringify(state));
  }));

  test('a detached socket cannot append its stale replay', scenario(FLOOD, false, async ({page, name}) => {
    await page.evaluate(name => {
      const stale = localTerminalSockets.get(active.conn.terminal);
      active.detach();
      active.show(name);
      (window as any).deliverStaleTerminalBytes = () => stale.onmessage({
        data: new TextEncoder().encode('STALE-TERMINAL-REPLAY\r\n').buffer});
    }, name);
    await page.waitForFunction(name => active?.conn?.name === name && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, name, {timeout: 10000});
    await page.evaluate(() => (window as any).deliverStaleTerminalBytes());
    await page.waitForTimeout(100);
    assert.ok(!await page.evaluate(() => {
      const b = active.term.buffer.active;
      return Array.from({length: b.length}, (_, i) => b.getLine(i)?.translateToString()).join('\n').includes('STALE-TERMINAL-REPLAY');
    }));
  }));

  test('a close that yields to refresh cannot retry a replaced socket', scenario(FLOOD, false, async ({page, name}) => {
    // A close handler awaits refresh(). Detaching in that gap used to let the old handler mark the
    // replacement socket disconnected and schedule its retry. The synchronous detach runs while
    // refresh's promise is pending.
    await page.evaluate(name => {
      const stale = localTerminalSockets.get(active.conn.terminal), old = active.conn;
      const done = stale.onclose();
      active.detach();
      active.show(name);
      (window as any).staleClose = {old, done};
    }, name);
    await page.waitForFunction(name => active?.conn?.name === name && active.conn !== (window as any).staleClose.old, name, {timeout: 10000});
    const state = await page.evaluate(async () => {
      const held = (window as any).staleClose;
      const before = {closed: held.old.closed, same: active.conn === held.old, wsSame: localTerminalSockets.get(held.old.terminal) === localTerminalSockets.get(active.conn?.terminal)};
      await held.done;
      return {before, retry: held.old.retry, current: active.conn?.name};
    });
    assert.deepEqual(state, {before: {closed: true, same: false, wsSame: false}, retry: 0, current: name});
  }));

  test('a desktop wheel up shows it and a click returns to the bottom', scenario(FLOOD, false, async ({page}) => {
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -600);
    await waitShown(page);
    assert.ok(!await atBottom(page));
    await page.click(BUTTON);
    await waitBottomHidden(page);
  }));

  test('a phone swipe shows it and a tap returns to the bottom', scenario(FLOOD, true, async opened => {
    const {page, finger} = opened;
    assert.ok(!await shown(page));
    await swipeScreenDown(opened);
    await waitShown(page);
    assert.ok(await page.evaluate(selector => (document.querySelector(selector) as HTMLElement).offsetWidth, BUTTON) >= 40);   // a touch target
    const [x, y] = centre(await box(page, BUTTON));
    await finger.touch('touchStart', x, y);
    await finger.touch('touchEnd', x, y);
    await waitBottomHidden(page);
  }));

  test('a phone alternate-screen swipe offers a shared return control for every CLI identity',
    scenario(ALTERNATE, true, async opened => {
      const {page, finger, name} = opened;
      const agents = ['claude', 'codex', 'vibe', 'pi', 'opencode', 'gemini', 'agy', 'copilot'];
      await page.evaluate(() => {
        (window as any).altWheel = {up: 0, down: 0};
        document.querySelector('.pane.active .xterm-screen')!.addEventListener('wheel', event => {
          const counts = (window as any).altWheel;
          if (event.deltaY < 0) counts.up++;
          else if (event.deltaY > 0) counts.down++;
        }, true);
      });
      for (const agent of agents) {
        // The same alternate-screen witness stands in for each CLI. This
        // checks the shared mobile path without launching authenticated tools.
        await page.evaluate(({name, agent}) => {
          const session = data.mesh.find((entry: any) => entry.id === name);
          session.agent = {type: agent, foreground: true};
        }, {name, agent});
        await swipeScreenDown(opened);
        await waitShown(page);
        assert.equal(await page.locator(BUTTON).getAttribute('aria-label'), ui('pane.fullscreenScrollDown'));
        const before = await page.evaluate(() => (window as any).altWheel.down);
        const [x, y] = centre(await box(page, BUTTON));
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await finger.touch('touchStart', x, y);
        await finger.touch('touchEnd', x, y);
        await page.waitForFunction(before => (window as any).altWheel.down > before, before, {timeout: 3000});
        const partial = await page.evaluate(() => (window as any).altWheel.down);
        assert.ok(partial < before + 96, 'the return scroll is sent progressively rather than in one click task');
        await page.waitForFunction(before => sbShown() && (window as any).altWheel.down >= before + 96,
          before, {timeout: 3000});
        assert.ok(await page.evaluate(() => !document.activeElement?.matches('#line-text, .xterm-helper-textarea')),
          'tapping the return control does not focus a text field or open the keyboard');
      }
      const counts = await page.evaluate(() => (window as any).altWheel);
      assert.ok(counts.up >= agents.length, JSON.stringify(counts));
      assert.ok(counts.down >= agents.length * 96, JSON.stringify(counts));
    }, 'alternate'));

  test('a long alternate-screen history can be descended in repeated mobile batches',
    scenario(LONG_ALTERNATE, true, async opened => {
      const {page, finger} = opened;
      await page.waitForFunction(() => active.term.buffer.active.type === 'alternate'
        && active.term.buffer.active.getLine(0)?.translateToString(true).startsWith('item 1'));
      await page.evaluate(() => {
        (window as any).altWheel = 0;
        document.querySelector('.pane.active .xterm-screen')!.addEventListener('wheel', event => {
          if (event.deltaY > 0) (window as any).altWheel++;
        }, true);
        (document.activeElement as HTMLElement | null)?.blur();
        const session = data.mesh.find((entry: any) => entry.id === active.id);
        session.agent = {type: 'claude', foreground: true};
      });
      let state = await witnessStatus(page);
      assert.equal(state.offset, 0);
      const lastOffset = await page.evaluate(() => 1000 - active.term.rows + 1);
      let batches = 0;
      while (state.offset < lastOffset && batches < 8) {
        if (batches === 0) {
          await swipeScreenDown(opened);
          await page.waitForTimeout(1000);  // let the TUI's own swipe glide finish
          await waitShown(page);
        } else assert.ok(await shown(page), 'the alternate-screen control stays available for another click');
        assert.equal(await page.locator(BUTTON).getAttribute('aria-label'), ui('pane.fullscreenScrollDown'));
        const beforeWheel = await page.evaluate(() => (window as any).altWheel);
        const beforeOffset = state.offset;
        const [x, y] = centre(await box(page, BUTTON));
        await finger.touch('touchStart', x, y);
        await finger.touch('touchEnd', x, y);
        await page.waitForFunction(before => (window as any).altWheel > before, beforeWheel, {timeout: 3000});
        await page.waitForFunction(before => (window as any).altWheel >= before + 96, beforeWheel, {timeout: 5000});
        assert.ok(await shown(page), 'the honest scroll-down control remains available for another batch');
        assert.ok(await page.evaluate(() => !document.activeElement?.matches('#line-text, .xterm-helper-textarea')),
          'tapping the control does not focus a text field or open the keyboard');
        const targetOffset = Math.min(lastOffset, beforeOffset + 96 * 3);
        state = await witnessStatus(page, 10000, next => next.offset >= targetOffset);
        batches++;
      }
      assert.ok(batches > 1, `the long history needed repeated batches (${batches})`);
      assert.equal(state.offset, lastOffset, JSON.stringify({state, lastOffset, batches}));
      assert.ok(await shown(page), 'the return control remains available because alternate-buffer position is opaque');
    }, 'alternate'));

  test('a phone tap keeps the bottom through a late stale viewport scroll', scenario(FLOOD, true, async opened => {
    // A browser scroll queued before the jump must not undo that explicit jump. xterm updates its buffer
    // position synchronously, while its native viewport can still dispatch an older scrollTop on the next
    // frame. This models that pending event after the real physical touch on the Mesh button.
    const {page, finger} = opened;
    await waitInitialized(page);
    await swipeScreenDown(opened);
    await waitShown(page);
    await page.evaluate(() => {
      const w = window as any;
      const term = active.term, viewport = document.querySelector('.pane.active .xterm-viewport') as HTMLElement;
      const staleScrollTop = viewport.scrollTop, scrollToBottom = term.scrollToBottom.bind(term);
      w.lateViewportInjected = false;
      w.lateViewportScrolls = 0;
      viewport.addEventListener('scroll', () => { if (w.lateViewportInjected) w.lateViewportScrolls++; });
      let injectOnce = true;
      term.scrollToBottom = (...args: unknown[]) => {
        const result = scrollToBottom(...args);
        if (injectOnce) {
          injectOnce = false;
          requestAnimationFrame(() => { w.lateViewportInjected = true; viewport.scrollTop = staleScrollTop; });
        }
        return result;
      };
    });
    const [x, y] = centre(await box(page, BUTTON));
    await finger.touch('touchStart', x, y);
    await finger.touch('touchEnd', x, y);
    await page.waitForFunction(() => (window as any).lateViewportScrolls > 0, undefined, {timeout: 3000});
    await page.evaluate(() => new Promise(done => requestAnimationFrame(done)));
    const state = await scrollState(page);
    assert.equal(state.viewportY, state.baseY, JSON.stringify(state));
    assert.ok(!await shown(page), JSON.stringify(state));
  }));

  test('a later history gesture cancels a pending bottom sync', scenario(FLOOD, false, async ({page}) => {
    // The stale-scroll guard cannot override a newer choice to read history.
    await waitInitialized(page);
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -900);
    await waitShown(page);
    const state = await page.evaluate(selector => {
      const pane = active, term = pane.term, viewport = document.querySelector('.pane.active .xterm-viewport') as HTMLElement;
      const staleScrollTop = viewport.scrollTop;
      (document.querySelector(selector) as HTMLElement).click();
      const pendingBeforeGesture = pane.conn.bottomSync;
      pane.termEl.dispatchEvent(new WheelEvent('wheel', {deltaY: -900, bubbles: true, cancelable: true}));
      term.scrollLines(-40);   // model the viewport movement the wheel owns
      const afterGesture = {follow: pane.conn.followOutput, pending: pane.conn.bottomSync};
      (window as any).historyGestureStaleScroll = 0;
      viewport.addEventListener('scroll', () => { (window as any).historyGestureStaleScroll++; }, {once: true});
      viewport.scrollTop = staleScrollTop;
      return {pendingBeforeGesture, afterGesture};
    }, BUTTON);
    assert.deepEqual(state, {pendingBeforeGesture: true, afterGesture: {follow: false, pending: false}});
    await page.waitForFunction(() => (window as any).historyGestureStaleScroll > 0, undefined, {timeout: 3000});
    await page.evaluate(() => new Promise(done => requestAnimationFrame(done)));
    assert.ok(!await atBottom(page));
    assert.ok(await shown(page));
  }));

  test('a tap stops a glide and the view stays at the bottom', scenario(FLOOD, true, async opened => {
    const {page} = opened;
    // Attach replay can still arm its redraw/final-follow cycle after the transcript has reached READY.
    // Start the gesture only after that cycle has finished, so a later automatic anchor cannot mask or
    // cause a glide.
    await waitInitialized(page);
    await swipeScreenDown(opened, 6, 8);   // a quick flick: it glides after the release
    await waitShown(page);
    await page.evaluate(selector => (document.querySelector(selector) as HTMLElement).click(), BUTTON);
    await waitBottomHidden(page);
    await page.waitForTimeout(1500);   // a glide that survived would have scrolled up again
    const state = await scrollState(page);
    assert.equal(state.viewportY, state.baseY, JSON.stringify(state));
    assert.ok(!await shown(page), JSON.stringify(state));
  }));

  test('to-bottom ignores a late terminal touch tail', scenario(FLOOD, true, async ({page, finger}) => {
    // A delayed move/end from the cancelled gesture must not restart its glide.
    await waitInitialized(page);
    const [x, y0, y1] = await screenDownBounds(page);
    await finger.touch('touchStart', x, y0);
    for (let step = 1; step <= 6; step++) {
      await finger.touch('touchMove', x, y0 + (y1 - y0) * step / 6);
      await page.waitForTimeout(8);
    }
    await waitShown(page);
    await page.evaluate(selector => (document.querySelector(selector) as HTMLElement).click(), BUTTON);
    // CDP can deliver a terminal input tail after the page-side click task. It belongs to the cancelled
    // gesture, not to a new swipe.
    await finger.touch('touchMove', x, y1 + 10);
    await finger.touch('touchEnd', x, y1 + 10);
    await page.waitForTimeout(100);
    const state = await scrollState(page);
    await page.evaluate(() => { active.stopGlide(); active.releaseOutput(); });
    assert.equal(state.viewportY, state.baseY, JSON.stringify(state));
    assert.ok(!await shown(page), JSON.stringify(state));
  }));

  test('it releases held output', scenario(PRINTING, true, async ({page, finger}) => {
    const [x, y0, y1] = await screenDownBounds(page);
    await finger.touch('touchStart', x, y0);
    // several moves, well past one row: the swipe gain depends on the measured speed, so a single short
    // move may scroll less than a row on a slow runner and never show the button
    for (let step = 1; step <= 5; step++) {
      await finger.touch('touchMove', x, y0 + (y1 - y0) * step / 5);   // output held from first move
      await page.waitForTimeout(16);
    }
    await waitShown(page);
    assert.ok(await page.evaluate(() => !!active.holdTimer));
    await page.evaluate(selector => (document.querySelector(selector) as HTMLElement).click(), BUTTON);
    assert.ok(await page.evaluate(() => !active.holdTimer && active.queuedOutput.length === 0));
    await finger.touch('touchEnd', x, y1);
  }));

  test('it shows when output arrives while scrolled up', scenario(PRINTING, false, async ({page}) => {
    // A real history gesture, unlike an attach/layout drift, opts out of live following until the reader
    // deliberately returns to the end.
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -900);
    await waitShown(page);
    await page.waitForTimeout(500);   // lines keep arriving: still shown
    assert.ok(await shown(page));
  }));

  test('returning to the bottom re-enables following after reading history', scenario(FLOOD, false, async ({page}) => {
    await waitInitialized(page);
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -900);
    await waitShown(page);
    await page.mouse.wheel(0, 100000);
    await waitBottomHidden(page);
    // A later xterm viewport race must not erase the user's deliberate return to the live end. The
    // following packet is ordinary terminal output.
    await page.evaluate(() => active.term.scrollLines(-40));
    await page.evaluate(() => localTerminalSockets.get(active.conn.terminal).onmessage({data: new TextEncoder().encode('after-manual-bottom\r\n').buffer}));
    await page.waitForFunction(() => sbAtBottom(), undefined, {timeout: 3000});
    assert.ok(!await shown(page));
  }));

  test('live output during a wheel return to the bottom keeps following', scenario(FLOOD, false, async ({page}) => {
    // The shared before-rAF race is covered for the desktop wheel path too.
    await waitInitialized(page);
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -900);
    await waitShown(page);
    await page.evaluate(() => active.term.scrollToLine(active.term.buffer.active.baseY - 1));
    await page.evaluate(() => {
      const note = active.noteUserScroll.bind(active);
      active.noteUserScroll = (towardEnd: boolean) => {
        note(towardEnd);
        if (!towardEnd) return;
        active.term.scrollToBottom();
        active.noteUserScroll = note;
        active.output(new TextEncoder().encode('while-wheel-returning-to-bottom\r\n'));
      };
    });
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(() => active.conn.followOutput && sbAtBottom(), undefined, {timeout: 3000});
    assert.ok(!await shown(page));
  }));

  for (const displacement of [0, 30, -30]) {
    // A duplicate position is not a new choice to read terminal history.
    test(`touch motion preserves an explicit direction (displacement ${displacement})`, scenario(FLOOD, true, async ({page}) => {
      await waitInitialized(page);
      const state = await page.evaluate(displacement => {
        const screen = document.querySelector('.pane.active .xterm-screen') as HTMLElement;
        const rect = screen.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const top = rect.top + rect.height * .2;
        const bottom = rect.top + rect.height * .8;
        const dispatch = (type: string, y: number) => {
          const point = new Touch({identifier: 1, target: screen, clientX: x, clientY: y});
          screen.dispatchEvent(new TouchEvent(type, {touches: [point], changedTouches: [point], bubbles: true, cancelable: true}));
        };
        dispatch('touchstart', bottom);
        dispatch('touchmove', top);
        const afterReturn = active.conn.followOutput;
        dispatch('touchmove', top - displacement);
        const afterZero = active.conn.followOutput;
        active.output(new TextEncoder().encode('after-zero-displacement\r\n'));
        const atPacket = active.conn.followOutput;
        active.stopGlide();
        active.releaseOutput();
        return {afterReturn, afterZero, atPacket};
      }, displacement);
      const follows = displacement >= 0;
      assert.deepEqual(state, {afterReturn: true, afterZero: follows, atPacket: follows});
    }));
  }

  test('a phone scroll starts even if the terminal child stops touchstart', scenario(FLOOD, true, async ({page}) => {
    // A child handling text touches must not leave Mesh without a swipe start.
    await waitInitialized(page);
    const state = await page.evaluate(() => {
      const screen = document.querySelector('.pane.active .xterm-screen') as HTMLElement;
      const viewport = document.querySelector('.pane.active .xterm-viewport') as HTMLElement;
      const rect = screen.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const bottom = rect.top + rect.height * .8;
      const top = rect.top + rect.height * .2;
      const stopStart = (event: Event) => event.stopPropagation();
      screen.addEventListener('touchstart', stopStart);
      const dispatch = (type: string, y: number) => {
        const point = new Touch({identifier: 1, target: screen, clientX: x, clientY: y});
        screen.dispatchEvent(new TouchEvent(type, {touches: type === 'touchend' ? [] : [point],
          changedTouches: [point], bubbles: true, cancelable: true}));
      };
      const before = viewport.scrollTop;
      dispatch('touchstart', top);
      dispatch('touchmove', bottom);
      const after = viewport.scrollTop;
      dispatch('touchend', bottom);
      active.stopGlide(); active.releaseOutput();
      screen.removeEventListener('touchstart', stopStart);
      return {before, after};
    });
    assert.ok(state.after < state.before - 20, JSON.stringify(state));
  }));

  test('a vertical phone swipe from the left edge reaches the terminal', scenario(FLOOD, true, async ({page}) => {
    // The drawer-edge recognizer must let a vertical first move scroll.
    await waitInitialized(page);
    const state = await page.evaluate(() => {
      const screen = document.querySelector('.pane.active .xterm-screen') as HTMLElement;
      const viewport = document.querySelector('.pane.active .xterm-viewport') as HTMLElement;
      const rect = screen.getBoundingClientRect();
      const x = Math.max(rect.left + 2, 20);
      const top = rect.top + rect.height * .2;
      const bottom = rect.top + rect.height * .8;
      const dispatch = (type: string, y: number) => {
        const point = new Touch({identifier: 2, target: screen, clientX: x, clientY: y});
        screen.dispatchEvent(new TouchEvent(type, {touches: type === 'touchend' ? [] : [point],
          changedTouches: [point], bubbles: true, cancelable: true}));
      };
      const before = viewport.scrollTop;
      dispatch('touchstart', top);
      dispatch('touchmove', bottom);
      const after = viewport.scrollTop;
      dispatch('touchend', bottom);
      active.stopGlide(); active.releaseOutput();
      return {x, before, after};
    });
    assert.ok(state.x < 40, JSON.stringify(state));
    assert.ok(state.after < state.before - 20, JSON.stringify(state));
  }));

  for (const frameDelta of [0, -1, 16]) {
    // A stale/zero animation timestamp must not manufacture a history gesture.
    test(`a nonpositive glide frame does not revoke following (frame delta ${frameDelta})`, scenario(FLOOD, true, async ({page}) => {
      await waitInitialized(page);
      const state = await page.evaluate(delta => new Promise<{afterFrame: boolean; atPacket: boolean}>(resolve => {
        const screen = document.querySelector('.pane.active .xterm-screen') as HTMLElement;
        const rect = screen.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const top = rect.top + rect.height * .2;
        const bottom = rect.top + rect.height * .8;
        const dispatch = (type: string, y: number) => {
          const point = new Touch({identifier: 1, target: screen, clientX: x, clientY: y});
          screen.dispatchEvent(new TouchEvent(type, {touches: type === 'touchend' ? [] : [point],
            changedTouches: [point], bubbles: true, cancelable: true}));
        };
        const raf = window.requestAnimationFrame;
        const now = performance.now;
        window.requestAnimationFrame = callback => {
          if (callback.name !== 'tick') return raf(callback);
          window.requestAnimationFrame = raf;
          return raf(() => {
            callback(1000 + delta);
            const afterFrame = active.conn.followOutput;
            active.output(new TextEncoder().encode('after-nonpositive-frame\r\n'));
            const atPacket = active.conn.followOutput;
            active.stopGlide();
            active.releaseOutput();
            resolve({afterFrame, atPacket});
          });
        };
        dispatch('touchstart', bottom);
        dispatch('touchmove', top);
        performance.now = () => 1000;
        dispatch('touchend', top);
        performance.now = now;
      }), frameDelta);
      assert.deepEqual(state, {afterFrame: true, atPacket: true});
    }));
  }

  test('live output during a phone manual return to the bottom keeps following', scenario(FLOOD, true, async ({page, finger}) => {
    // The touch-release/write race cannot turn a manual return into history. The injected packet is
    // delivered after Mesh handles the final downward touch movement but before its pending animation
    // frame: the live writer ordering which previously advanced baseY before Mesh recorded that the
    // person had reached the former end.
    await waitInitialized(page);
    const screen = await box(page, '.pane.active .xterm-screen');
    const x = (screen.left + screen.right) / 2;
    const top = screen.top + (screen.bottom - screen.top) * .2;
    const bottom = screen.top + (screen.bottom - screen.top) * .8;
    await finger.touch('touchStart', x, top);
    await finger.touch('touchMove', x, bottom);   // read older output
    await page.waitForTimeout(80);
    await page.evaluate(() => { active.stopGlide(); active.releaseOutput(); });
    await finger.touch('touchEnd', x, bottom);
    await page.waitForFunction(() => !active.conn.followOutput && !sbAtBottom(), undefined, {timeout: 3000});
    // Put the reader one line above the end. The following real upward finger move reaches the native
    // end. Intercept immediately after Mesh begins holding output: xterm has recorded the end but Mesh's
    // rAF has not yet committed the candidate. A live packet in that exact gap must use the ordinary
    // pre-write commit, not turn the reader back into history.
    await page.evaluate(() => active.term.scrollToLine(active.term.buffer.active.baseY - 1));
    await page.evaluate(() => new Promise(done => requestAnimationFrame(done)));
    await page.evaluate(() => {
      const w = window as any;
      const hold = active.holdOutput.bind(active);
      const resume = active.resumeFollowing.bind(active);
      w.returnRace = {path: null, before: null, followAtPacket: null};
      const inject = (path: string, connection: any) => {
        if (w.returnRace.path) return;
        const b = active.term.buffer.active;
        w.returnRace.path = path;
        w.returnRace.before = {candidate: connection?.followCandidate, follow: active.conn?.followOutput,
          viewportY: b.viewportY, baseY: b.baseY};
        active.holdOutput = hold;
        active.resumeFollowing = resume;
        // Still in the real touchmove task, before noteUserScroll's rAF.
        active.output(new TextEncoder().encode('while-returning-to-bottom\r\n'));
        w.returnRace.followAtPacket = active.conn.followOutput;
        active.releaseOutput();
      };
      active.holdOutput = () => {
        hold();
        const b = active.term.buffer.active;
        // Some xterm/browser combinations have synchronised the native scroll already; then output()
        // must commit that candidate before writing.
        if (b.viewportY === b.baseY) inject('native-end', active.conn);
      };
      active.resumeFollowing = (connection: any) => {
        const b = active.term.buffer.active;
        const predictive = connection?.followCandidate && b.viewportY < b.baseY;
        resume(connection);
        // Other combinations reach the same point through Mesh's synchronous touch projection. Inject
        // immediately after that re-enable.
        if (predictive) inject('projection', connection);
      };
    });
    await finger.touch('touchStart', x, bottom);
    await finger.touch('touchMove', x, top);   // manual return to the live end
    await finger.touch('touchEnd', x, top);
    await page.waitForTimeout(500);
    const state = await page.evaluate(() => {
      const b = active.term.buffer.active;
      return {follow: active.conn.followOutput, candidate: active.conn.followCandidate, viewportY: b.viewportY, baseY: b.baseY};
    });
    const race = await page.evaluate(() => (window as any).returnRace);
    assert.ok(['native-end', 'projection'].includes(race.path), JSON.stringify(race));
    assert.ok(race.before.candidate && !race.before.follow, JSON.stringify(race));
    if (race.path === 'native-end') assert.equal(race.before.viewportY, race.before.baseY, JSON.stringify(race));
    else assert.ok(race.before.viewportY < race.before.baseY, JSON.stringify(race));
    assert.ok(race.followAtPacket, JSON.stringify(race));
    assert.ok(state.follow && state.viewportY === state.baseY, JSON.stringify(state));
    assert.ok(!await shown(page));
  }));

  test('hidden in the alternate buffer', scenario(ALTERNATE, false, async ({page}) => {
    await page.waitForTimeout(300);
    assert.ok(!await shown(page));
  }, 'alternate'));

  test('the alternate buffer hides it after it was shown', scenario(FLOOD, false, async ({page}) => {
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -600);
    await waitShown(page);
    await page.evaluate(() => active.term.write('\x1b[?1049h'));
    await page.waitForFunction(() => !sbShown(), undefined, {timeout: 3000});
  }));

  test('on a phone it does not cover the input line, the key bar or the scrollbar', scenario(FLOOD, true, async opened => {
    const {page} = opened;
    await page.locator('#line-keys').click();
    await swipeScreenDown(opened);
    await waitShown(page);
    await page.waitForTimeout(300);   // the fade ends
    const button = await box(page, BUTTON);
    assert.ok(await page.evaluate(() => !(document.querySelector('#line') as HTMLElement).hidden));
    assert.ok(!overlaps(button, await box(page, '#line')));
    assert.ok(await page.evaluate(() => !(document.querySelector('#keys') as HTMLElement).hidden));
    assert.ok(!overlaps(button, await box(page, '#keys')));
    const viewport = await box(page, '.pane.active .xterm-viewport');
    const scrollbarStrip = {...viewport, left: viewport.right - 12};
    assert.ok(!overlaps(button, scrollbarStrip));
    const pane = await box(page, '.pane.active .pane-body');
    assert.ok(pane.left <= button.left && button.right <= pane.right);
    assert.ok(pane.top <= button.top && button.bottom <= pane.bottom);
  }));

  test('on desktop it is smaller and clear of the scrollbar', scenario(FLOOD, false, async ({page}) => {
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, -600);
    await waitShown(page);
    await page.waitForTimeout(300);
    const button = await box(page, BUTTON);
    assert.ok(button.right - button.left < 40);
    const viewport = await box(page, '.pane.active .xterm-viewport');
    assert.ok(button.right <= viewport.right - 12);
  }));
});
