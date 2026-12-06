// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The emulated phone of the touch and Pi browser tests: a shell session opened in a touch Chromium
// context, a command typed into it, and the raw touch gestures (Chrome DevTools protocol) used on it.
import assert from 'node:assert/strict';
import type {CDPSession, Page} from 'playwright-core';
import {type Desk, PHONE} from './batch3-desk.ts';

// app.js script-scope bindings, read inside page functions (the page's policy refuses eval).
/* eslint-disable @typescript-eslint/no-explicit-any */
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;

export type PhoneTab = Page & {cdp: CDPSession};

export const FLOOD = 'exec bash --norc\rclear; seq 1 300\r';
export const TRACK = "exec bash --norc\rclear; printf '\\033[?1000h'; seq 1 300; read\r";
export const ALTERNATE = "exec bash --norc\rclear; seq 1 300; printf '\\033[?1049h\\033[?1000h'; seq 1 300; read\r";
export const LOOP_LINES = 300;
// a program that keeps printing: one numbered line every 20 ms, after a screenful of history
export const PRINTING = `exec bash --norc\rclear; seq 1 300; for i in $(seq 1 ${LOOP_LINES}); do echo L$i; sleep 0.02; done; read\r`;

export const scrollTop = (tab: Page): Promise<number> =>
  tab.evaluate(() => (document.querySelector('.pane.active .xterm-viewport') as HTMLElement).scrollTop);

export const bufferLines = (tab: Page): Promise<string[]> => tab.evaluate(() => {
  const b = active.term.buffer.active, out: string[] = [];
  for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true));
  return out;
});

export const DEFAULT_READY = () => active.term.buffer.active.length > active.term.rows + 100;

/** Open a shell session `name` on the phone, type `command` and wait for `ready`. */
export async function openPhone(desk: Desk, home: string, command: string, ready: () => boolean = DEFAULT_READY,
    name = 'tch'): Promise<PhoneTab> {
  await desk.newShell(name, home);
  const context = await desk.context(PHONE);
  const page = await context.newPage();
  await desk.signIn(page);
  // The sidebar is drawn on the frame after a listing is applied: wait for the drawn row.
  await page.waitForFunction(id => document.querySelector(`#list .item[data-id="${id}"]`) !== null, name, {timeout: 30000});
  await page.evaluate(id => (document.querySelector(`#list .item[data-id="${id}"]`) as HTMLElement).click(), name);
  await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 30000});
  // An open socket is not an attached terminal: `active.send` returns nothing, drops the bytes or
  // retains them for review until the terminal is open and bound and no replay is under way, and the shell
  // takes input once its first prompt is drawn. Send once, when all of that holds.
  await page.waitForFunction(() => {
    const c = active?.conn, b = active?.term?.buffer?.active;
    if (!c?.terminal?.isOpen() || !c.terminal.isBound(c.name, c.created)) return false;
    if (c.initializing || c.waitingListing || c.replaying || c.draining || c.replayPending || c.v2AwaitingCapability) return false;
    if (!b) return false;
    for (let i = 0; i < b.length; i++) if (b.getLine(i)!.translateToString(true).trim() !== '') return true;
    return false;
  }, undefined, {timeout: 30000});
  await page.evaluate(text => { active.send(text); }, command);
  await page.waitForFunction(ready, undefined, {timeout: 30000}).catch(async (error: Error) => {
    error.message += `\nbuffer: ${JSON.stringify((await bufferLines(page)).filter(Boolean).slice(0, 20))}`;
    throw error;
  });
  await page.waitForTimeout(300);
  return Object.assign(page, {cdp: await context.newCDPSession(page)});
}

export async function finger(tab: PhoneTab, kind: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number): Promise<void> {
  const touchPoints = kind === 'touchEnd' ? [] : [{x, y}];
  await tab.cdp.send('Input.dispatchTouchEvent', {type: kind, touchPoints});
}

/** Finger moves from y0 to y1; returns the viewport's scrollTop after each step. */
export async function swipe(tab: PhoneTab, x: number, y0: number, y1: number, steps = 12, pause = 16): Promise<number[]> {
  const seen: number[] = [];
  await finger(tab, 'touchStart', x, y0);
  for (let i = 1; i <= steps; i++) {
    await finger(tab, 'touchMove', x, y0 + (y1 - y0) * i / steps);
    await tab.waitForTimeout(pause);
    seen.push(await scrollTop(tab));
  }
  await finger(tab, 'touchEnd', x, y1);
  return seen;
}

/** Keep gestures in the terminal when the responsive header grows. */
export async function terminalTouchPath(tab: Page, travel: number): Promise<[number, number, number]> {
  const rect = await tab.evaluate(() => {
    const r = document.querySelector('.pane.active .xterm-screen')!.getBoundingClientRect();
    return {left: r.left, right: r.right, top: r.top, bottom: r.bottom};
  });
  const x = (rect.left + rect.right) / 2;
  const y0 = rect.top + 24;
  const y1 = Math.min(rect.bottom - 24, y0 + travel);
  assert.ok(y1 - y0 >= 40, JSON.stringify(rect));
  return [x, y0, y1];
}
