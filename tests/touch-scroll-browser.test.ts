// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Touch scrolling in an emulated phone browser. A swipe on the text moves the scrollback to the
// pixel, like the native scroll at the right edge; a program that tracks the mouse gets wheel events
// instead; a tap still opens the input line. Replaces tests/browser/test_touch_scroll.py.
// Needs a Chromium: MESH_CHROMIUM=<path> (skipped without it; MESH_REQUIRE_BROWSER=1 makes the
// absence a failure) and the native PTY host of MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import {after, afterEach, before, describe, test} from 'node:test';
import type {Browser} from 'playwright-core';
import {Desk, skip, launch, ui} from './browser-fixtures/batch3-desk.ts';
import {ALTERNATE, FLOOD, LOOP_LINES, PRINTING, TRACK, type PhoneTab, bufferLines, openPhone, scrollTop, swipe,
  terminalTouchPath, finger} from './browser-fixtures/batch3-phone.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;

let browser: Browser;
let desk: Desk | undefined;
before(async () => { if (!skip) browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await desk?.stop(); desk = undefined; });

async function phone(command: string, ready?: () => boolean): Promise<PhoneTab> {
  desk = await Desk.start(browser);
  return openPhone(desk, desk.dir(), command, ready);
}

const ALTERNATE_READY = () => active.term.buffer.active.type === 'alternate';

// The first cell holding text, as a point on the screen.
const textPoint = (tab: PhoneTab, margin: number): Promise<[number, number] | null> => tab.evaluate(from => {
  const term = active.term, screen = document.querySelector('.pane.active .xterm-screen')!;
  const box = screen.getBoundingClientRect(), buffer = term.buffer.active;
  for (let visual = 0; visual < term.rows; visual++) {
    const row = buffer.viewportY + visual, line = buffer.getLine(row);
    for (let col = from; col < term.cols - (from ? 1 : 0); col++) {
      if (line?.getCell(col)?.getChars()?.trim()) {
        return [box.left + (col + .5) * box.width / term.cols, box.top + (visual + .5) * box.height / term.rows] as [number, number];
      }
    }
  }
  return null;
}, margin);
const TEXT_POINT = 0;
const INTERIOR_TEXT_POINT = 2;

async function longPress(tab: PhoneTab, x: number, y: number): Promise<void> {
  await finger(tab, 'touchStart', x, y);
  await tab.waitForTimeout(650);   // exceeds LONG_PRESS_MS with CI scheduling slack
}

const wheelCounter = (tab: PhoneTab) => tab.evaluate(() => {
  (window as any).__wheel = 0;
  document.querySelector('.pane.active .xterm-screen')!.addEventListener('wheel', () => (window as any).__wheel++, true);
});
// every write to the terminal, with its time and size
const spyWrites = (tab: PhoneTab) => tab.evaluate(() => {
  (window as any).__writes = [];
  const w = active.term.write.bind(active.term);
  active.term.write = (d: any, cb: any) => { (window as any).__writes.push([performance.now(), d?.length]); return w(d, cb); };
});
const wheelCount = (tab: PhoneTab): Promise<number> => tab.evaluate(() => (window as any).__wheel);

describe('touch scrolling on a phone', {skip}, () => {
  test('typing a one-line draft while reading scrollback does not resize the composer', async () => {
    const tab = await phone(FLOOD, () => {
      const buffer = active.term.buffer.active;
      for (let i = 0; i < buffer.length; i++) {
        if (buffer.getLine(i)?.translateToString(true).trim() === '300') return true;
      }
      return false;
    });
    await tab.locator('#line-text').focus();
    await tab.keyboard.type('draft');
    await tab.waitForFunction(() => active.term.buffer.active.baseY >= 20);
    const distanceFromEnd = () => tab.evaluate(() => active.term.buffer.active.baseY - active.term.buffer.active.viewportY);
    // A late terminal resize may return the viewport to the end. Require stable buffer geometry
    // and a reader that stays above the latest output before observing composer changes.
    await tab.waitForFunction(() => {
      const term = active.term, buffer = term.buffer.active, now = performance.now();
      const geometry = `${term.rows}:${term.cols}:${buffer.baseY}`;
      const probe = (window as any).__scrollPrecondition ??= {geometry, since: now};
      if (probe.geometry !== geometry) { probe.geometry = geometry; probe.since = now; return false; }
      if (buffer.baseY - buffer.viewportY < 10) {
        term.scrollLines(-20);
        probe.since = now;
        return false;
      }
      return now - probe.since >= 200;
    });
    assert.ok(await distanceFromEnd() >= 10, 'the reader is above the latest output');
    await tab.evaluate(() => {
      (window as any).__lineResizes = 0;
      new MutationObserver(() => (window as any).__lineResizes++)
        .observe(document.querySelector('#line-text')!, {attributes: true, attributeFilter: ['style']});
    });
    await tab.keyboard.type(' while reading');
    assert.equal(await tab.evaluate(() => (window as any).__lineResizes), 0,
      'a one-line draft does not repeatedly resize the focused composer');
    const oneLineHeight = await tab.locator('#line-text').evaluate(node => node.getBoundingClientRect().height);
    await tab.locator('#line-text').fill('first line\nsecond line\nthird line');
    assert.ok(await tab.locator('#line-text').evaluate(node => node.getBoundingClientRect().height) > oneLineHeight,
      'a multi-line draft still grows the composer');
    await tab.locator('#line-text').fill('short');
    assert.equal(await tab.locator('#line-text').evaluate(node => node.getBoundingClientRect().height), oneLineHeight,
      'shortening the draft shrinks it without a transient collapse of the focused field');
    await tab.locator('#line-text').fill('A sentence that wraps on a narrow phone screen. '.repeat(8));
    assert.ok(await tab.locator('#line-text').evaluate(node => node.getBoundingClientRect().height) > oneLineHeight,
      'text wrapping without explicit newlines still grows the composer');
  });

  test('a long press on terminal text selects it', async () => {
    const tab = await phone(FLOOD);
    const [x, y] = (await textPoint(tab, TEXT_POINT))!;
    await longPress(tab, x, y);
    assert.ok(await tab.evaluate(() => active.term.hasSelection()));
    assert.ok(await tab.evaluate(() => active.term.getSelection().length) > 0);
    await finger(tab, 'touchEnd', x, y);
  });

  test('the phone copy button copies the custom terminal selection', async () => {
    const tab = await phone(FLOOD);
    const [x, y] = (await textPoint(tab, TEXT_POINT))!;
    await longPress(tab, x, y);
    await finger(tab, 'touchEnd', x, y);
    await tab.evaluate(() => {
      (window as any).__copied = null;
      // Mobile Chromium may clear xterm's canvas selection while synthesising
      // its compatibility click after touchend; exercise that fallback exactly.
      active.term.clearSelection();
      if (!active.mobileSelection) throw new Error('long-press text was not retained');
      Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
        writeText: async (text: string) => { (window as any).__copied = text; },
      }});
      (document.querySelector('#keys button[data-k="copy"]') as HTMLElement).click();
    });
    assert.ok(await tab.evaluate(() => (window as any).__copied?.length) > 0);
    assert.ok(!await tab.evaluate(() => active.mobileSelection));
  });

  test('the phone copy button explains a clipboard refusal', async () => {
    const tab = await phone(FLOOD);
    const [x, y] = (await textPoint(tab, TEXT_POINT))!;
    await longPress(tab, x, y);
    await finger(tab, 'touchEnd', x, y);
    await tab.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
        writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); },
      }});
      (document.querySelector('#keys button[data-k="copy"]') as HTMLElement).click();
    });
    await tab.waitForFunction(text => document.querySelector('#flash')!.textContent === text, ui('clipboard.copyDenied'));
  });

  test('the phone paste button is an explicit clipboard action', async () => {
    const tab = await phone(FLOOD);
    assert.ok(await tab.evaluate(() => {
      (window as any).__pasted = false;
      active.pasteClipboard = async () => { (window as any).__pasted = true; };
      (document.querySelector('#keys button[data-k="paste"]') as HTMLElement).click();
      return (window as any).__pasted;
    }));
  });

  test('a swipe on the text scrolls to the pixel', async () => {
    const tab = await phone(FLOOD);
    const row = await tab.evaluate(() => document.querySelector('.pane.active .xterm-screen')!.clientHeight / active.term.rows);
    const before = await scrollTop(tab);
    assert.ok(before > 0);
    const seen = await swipe(tab, 200, 300, 300 + 7 * 13 + 3);   // finger down: towards older output
    const moved = before - seen.at(-1)!;
    assert.ok(moved > 60, JSON.stringify([before, seen]));   // it follows the finger (plus a little glide)
    assert.ok(seen.some(v => Math.abs(v / row - Math.round(v / row)) > 0.1), JSON.stringify([row, seen]));   // not only whole rows
    // xterm followed the viewport: the buffer is not at the bottom any more
    assert.ok(await tab.evaluate(() => active.term.buffer.active.viewportY < active.term.buffer.active.baseY));
  });

  test('a swipe starting on a rendered glyph scrolls to the pixel', async () => {
    // A physical phone starts on a glyph, not an empty part of the canvas.
    const tab = await phone(FLOOD);
    const [x, y] = (await textPoint(tab, INTERIOR_TEXT_POINT))!;
    const before = await scrollTop(tab);
    const seen = await swipe(tab, x, y, y + 7 * 13 + 3);
    const moved = before - seen.at(-1)!;
    assert.ok(moved > 60, JSON.stringify([before, [x, y], seen]));
    assert.ok(await tab.evaluate(() => active.term.buffer.active.viewportY < active.term.buffer.active.baseY));
  });

  test('a vertical swipe from the left edge reaches the terminal', async () => {
    // The drawer's edge gesture must not consume a vertical text scroll.
    const tab = await phone(FLOOD);
    const before = await scrollTop(tab);
    await swipe(tab, 24, 260, 440, 1, 0);
    await tab.waitForTimeout(100);
    assert.ok(await scrollTop(tab) < before - 60);
  });

  test('a swipe up returns towards the end', async () => {
    const tab = await phone(FLOOD);
    const [x, y0, y1] = await terminalTouchPath(tab, 300);
    await swipe(tab, x, y0, y1);
    await tab.waitForTimeout(1500);   // the glide ends
    const mid = await scrollTop(tab);
    await swipe(tab, x, y1, y0);
    await tab.waitForTimeout(1500);
    assert.ok(await scrollTop(tab) > mid);
  });

  test('a fullscreen program tracking the mouse gets wheel events', async () => {
    const tab = await phone(ALTERNATE, ALTERNATE_READY);
    await tab.waitForFunction(() => active.term.buffer.active.type === 'alternate' && active.term.modes.mouseTrackingMode !== 'none', undefined, {timeout: 10000});
    await wheelCounter(tab);
    const before = await scrollTop(tab);
    await swipe(tab, 200, 500, 200);
    await tab.waitForFunction(() => (window as any).__wheel >= 2, undefined, {timeout: 3000});
    assert.equal(await scrollTop(tab), before);   // the viewport is not scrolled: no scrollback there
  });

  test('a fast fullscreen swipe keeps more than the first fifteen notches', async () => {
    // A quick drag must not silently discard most of the requested history.
    // This exercises the alternate buffer used by full-screen agent clients. The
    // finger stays down until the queue drains, so momentum cannot mask a lost
    // move. It is a browser regression, not a physical Android acceptance test.
    const tab = await phone(ALTERNATE, ALTERNATE_READY);
    await tab.waitForFunction(() => active.term.modes.mouseTrackingMode !== 'none', undefined, {timeout: 10000});
    await wheelCounter(tab);
    const [x, top, bottom] = await terminalTouchPath(tab, 360);
    await finger(tab, 'touchStart', x, bottom);
    await finger(tab, 'touchMove', x, top);
    await tab.waitForFunction(() => (window as any).__wheel >= 25, undefined, {timeout: 3000});
    const count = await wheelCount(tab);
    await finger(tab, 'touchEnd', x, top);
    assert.ok(count >= 25, String(count));
  });

  test('a new touch cancels queued fullscreen wheel events', async () => {
    const tab = await phone(ALTERNATE, ALTERNATE_READY);
    await tab.waitForFunction(() => active.term.modes.mouseTrackingMode !== 'none', undefined, {timeout: 10000});
    await wheelCounter(tab);
    const [x, top, bottom] = await terminalTouchPath(tab, 360);
    await finger(tab, 'touchStart', x, bottom);
    await finger(tab, 'touchMove', x, top);
    await tab.waitForFunction(() => (window as any).__wheel >= 4, undefined, {timeout: 3000});
    await finger(tab, 'touchEnd', x, top);
    await finger(tab, 'touchStart', x, top);
    const stopped = await wheelCount(tab);
    await tab.waitForTimeout(250);
    assert.equal(await wheelCount(tab), stopped);
    await finger(tab, 'touchEnd', x, top);
  });

  test('mouse reports waiting for ack do not move the terminal under a touch', async () => {
    const tab = await phone(ALTERNATE, ALTERNATE_READY);
    await tab.waitForFunction(() => active.term.modes.mouseTrackingMode !== 'none', undefined, {timeout: 10000});
    await tab.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn.terminal), original = socket.onmessage;
      (window as any).__heldReports = [];
      socket.onmessage = (event: MessageEvent) => {
        if (typeof event.data === 'string' && JSON.parse(event.data).t === 'input_ack') {
          (window as any).__heldReports.push(event);
          return;
        }
        original.call(socket, event);
      };
      (window as any).__releaseReports = () => {
        socket.onmessage = original;
        for (const event of (window as any).__heldReports) original.call(socket, event);
      };
    });
    const [x, top, bottom] = await terminalTouchPath(tab, 360);
    await finger(tab, 'touchStart', x, bottom);
    await finger(tab, 'touchMove', x, top);
    await tab.waitForFunction(() => (window as any).__heldReports.length > 0, undefined, {timeout: 3000});
    assert.ok(await tab.evaluate(() => active.inputAck.state === 'sending'
      && active.inputAck.pendingBytes > 0 && active.inputAck.pendingHumanBytes === 0
      && document.querySelector('.pane.active .p-input-review') === null));
    await finger(tab, 'touchEnd', x, top);
    await finger(tab, 'touchStart', x, top);
    assert.ok(await tab.evaluate(([px, py]) => document.elementFromPoint(px!, py!)!.closest('.term') !== null, [x, top]));
    await finger(tab, 'touchEnd', x, top);
    await tab.evaluate(() => (window as any).__releaseReports());
    await tab.waitForFunction(() => active.inputAck.state === 'ready', undefined, {timeout: 3000});
  });

  test('the normal buffer scrolls per pixel even when the program tracks the mouse', async () => {
    const tab = await phone(TRACK);
    await tab.waitForFunction(() => active.term.modes.mouseTrackingMode !== 'none', undefined, {timeout: 10000});
    assert.equal(await tab.evaluate(() => active.term.buffer.active.type), 'normal');
    await wheelCounter(tab);
    const before = await scrollTop(tab);
    const seen = await swipe(tab, 200, 300, 300 + 7 * 13 + 3);
    assert.ok(before - seen.at(-1)! > 60, JSON.stringify([before, seen]));
    assert.equal(await wheelCount(tab), 0);   // no wheel notch went to the program
  });

  test('a swipe while the program prints follows the finger', async () => {
    const tab = await phone(PRINTING);
    const [x, y0, y1] = await terminalTouchPath(tab, 160);
    const seen = await swipe(tab, x, y0, y1, 20, 30);   // finger down: towards older output
    const series = seen.slice(2);   // the first samples still see output written just before the finger moved
    const steps = series.slice(0, -1).map((a, i) => a - series[i + 1]!);   // positive: moved up, as the finger does
    assert.ok(steps.every(d => d >= -1), JSON.stringify(series));   // never snaps back
    assert.ok(steps.filter(d => d > 0).length >= 14, JSON.stringify(series));   // keeps moving at (nearly) every step
    const travel = series[0]! - series.at(-1)!;
    assert.ok(travel > 100 && travel < 250, JSON.stringify(series));   // about the finger's travel (140 px here)
  });

  test('the phone reader keeps the same line when the full scrollback trims', async () => {
    const tab = await phone('exec bash --norc\rclear; seq 1 30000; read\r');
    await tab.waitForFunction(() => active.term.buffer.active.length >= 20000, undefined, {timeout: 10000});
    await tab.waitForFunction(() => {
      const b = active.term.buffer.active;
      return b.getLine(b.baseY + b.cursorY - 1)?.translateToString(true) === '30000';
    }, undefined, {timeout: 10000});
    await swipe(tab, 200, 250, 550, 8, 8);
    await tab.evaluate(() => { active.stopGlide(); active.releaseOutput(); });
    await tab.waitForTimeout(100);
    const viewportLine = () => tab.evaluate(() => {
      const b = active.term.buffer.active;
      return b.getLine(b.viewportY)?.translateToString(true);
    });
    const before = await viewportLine();
    await tab.evaluate(() => {
      for (let i = 0; i < 20; i++) active.output(new TextEncoder().encode(`new-${i}\r\n`));
    });
    await tab.waitForTimeout(300);
    assert.equal(await viewportLine(), before);
  });

  test('output is intact and in order after a swipe', async () => {
    const tab = await phone(PRINTING);
    await swipe(tab, 200, 200, 360, 20, 30);
    await tab.waitForFunction(last => {
      const b = active.term.buffer.active;
      for (let i = 0; i < b.length; i++) if (b.getLine(i).translateToString(true) === last) return true;
      return false;
    }, `L${LOOP_LINES}`, {timeout: 20000});
    const lines = (await bufferLines(tab)).filter(line => line.startsWith('L') && /^[0-9]+$/.test(line.slice(1)));
    assert.deepEqual(lines, Array.from({length: LOOP_LINES}, (_, i) => `L${i + 1}`));
  });

  test('output is held while the finger scrolls and released after', async () => {
    const tab = await phone(PRINTING);
    await spyWrites(tab);
    await tab.evaluate(() => {
      const hold = active.holdOutput;
      active.holdOutput = function (...args: unknown[]) {
        (window as any).__holdStarted ??= performance.now();
        return hold.apply(this, args);
      };
    });
    const [x, y0, y1] = await terminalTouchPath(tab, 40);
    await finger(tab, 'touchStart', x, y0);
    await finger(tab, 'touchMove', x, y1);
    await tab.waitForFunction(() => (window as any).__holdStarted !== undefined);
    const t0 = await tab.evaluate(() => (window as any).__holdStarted as number);
    await tab.waitForFunction(() => performance.now() >= (window as any).__holdStarted + 600);
    const held = await tab.evaluate(start => (window as any).__writes.filter(([t]: number[]) => t > start! && t <= start! + 600).length, t0);
    await finger(tab, 'touchEnd', x, y1);
    await tab.waitForTimeout(2500);   // the glide ends
    assert.equal(held, 0);
    assert.ok(await tab.evaluate(start => (window as any).__writes.filter(([t]: number[]) => t > start! + 600).length, t0) > 0);
  });

  test('a long hold of the finger does not hold output beyond the cap', async () => {
    const tab = await phone(PRINTING);
    await spyWrites(tab);
    const [x, y0, y1] = await terminalTouchPath(tab, 40);
    await finger(tab, 'touchStart', x, y0);
    await finger(tab, 'touchMove', x, y1);
    const start = await tab.evaluate(() => performance.now());
    await tab.waitForTimeout(3500);   // the finger stays down, still
    const writes: [number, number][] = await tab.evaluate(() => (window as any).__writes);
    const stamps = [start, ...writes.filter(([t]) => t > start).map(([t]) => t)];
    await finger(tab, 'touchEnd', x, y1);
    const gaps = stamps.slice(1).map((b, i) => b - stamps[i]!);
    assert.ok(stamps.length >= 3, JSON.stringify(stamps));
    assert.ok(Math.max(...gaps) > 700, JSON.stringify(gaps));    // it was held...
    assert.ok(Math.max(...gaps) < 1400, JSON.stringify(gaps));   // ...but not beyond the cap (1000 ms plus timer slack)
  });

  test('a tap does not hold output', async () => {
    const tab = await phone(PRINTING);
    await spyWrites(tab);
    await finger(tab, 'touchStart', 200, 300);
    await finger(tab, 'touchEnd', 200, 300);
    const t0 = await tab.evaluate(() => performance.now());
    await tab.waitForTimeout(400);
    // ~50 lines a second keep arriving, a few writes per 100 ms
    assert.ok(await tab.evaluate(start => (window as any).__writes.filter(([t]: number[]) => t > start).length, t0) >= 5);
  });

  test('a tap opens the input line', async () => {
    const tab = await phone(FLOOD);
    assert.ok(await tab.evaluate(() => touch && !(document.querySelector('#line') as HTMLElement).hidden), 'a phone: the input line is there');
    // the socket's onopen focuses the terminal: tap only once it is open, or that focus
    // lands after ours (a race seen on slower CI runners)
    await tab.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN, undefined, {timeout: 10000});
    await tab.waitForTimeout(200);
    await tab.evaluate(() => (document.activeElement as HTMLElement).blur());
    await finger(tab, 'touchStart', 200, 300);
    await finger(tab, 'touchEnd', 200, 300);
    try {
      await tab.waitForFunction(() => document.activeElement?.id === 'line-text', undefined, {timeout: 3000});
    } catch {
      assert.fail(JSON.stringify(await tab.evaluate(() => ({tag: document.activeElement?.tagName, cls: document.activeElement?.className, id: document.activeElement?.id}))));
    }
  });
});
