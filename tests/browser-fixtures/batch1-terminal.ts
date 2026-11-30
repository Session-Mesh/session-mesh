// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What the terminal browser tests of the Python port batch 1 share, beyond tests/terminal-browser-lib.ts:
// the interface catalog (the ui() of tests/browser/conftest.py), the plain shell of
// tests/conftest.py (plain_transport_shell), real touch input through the DevTools protocol
// (tests/browser/test_touch_scroll.py), and a session per test on one shared mesh.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {CDPSession, Page} from 'playwright-core';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const CATALOG = JSON.parse(fs.readFileSync(path.join(REPO, 'static', 'i18n', 'en.json'), 'utf8')) as
  Record<string, string | {one: string; other: string}>;

/** The English interface text of `key`, placeholders filled (the suite runs in English). */
export function ui(key: string, params: Record<string, string | number> = {}): string {
  const entry = CATALOG[key];
  if (entry === undefined) throw new Error(`no interface text for ${key}`);
  const text = typeof entry === 'string' ? entry : (params.n === 1 ? entry.one : entry.other);
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole));
}

/** A shell script that runs bash without profile or rc file, whatever login argument the host appends. */
export function plainShell(): {SHELL: string} {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-plain-shell-'));
  const script = path.join(directory, 'plain-bash');
  fs.writeFileSync(script, '#!/bin/sh\nexec /bin/bash --noprofile --norc -i\n', {mode: 0o700});
  return {SHELL: script};
}

export const PHONE = {width: 390, height: 800};
export const DESKTOP = {width: 1000, height: 600};
export const DESKTOP_WIDE = {width: 1000, height: 700};

export const FLOOD = 'exec bash --norc\rclear; seq 1 300\r';
export const ALTERNATE = 'exec bash --norc\rclear; seq 1 300; printf \'\\033[?1049h\\033[?1000h\'; seq 1 300; read\r';
// a program that keeps printing: one numbered line every 20 ms, after a screenful of history
export const PRINTING = 'exec bash --norc\rclear; seq 1 300; for i in $(seq 1 300); do echo L$i; sleep 0.02; done; read\r';

let sessions = 0;
/** A session name no other test of the process used: tests share one server and its sessions. */
export function uniqueName(prefix: string): string {
  sessions += 1;
  return `${prefix}${sessions}`;
}

/** Real touch input: the same DevTools events a finger sends. */
export class Finger {
  private readonly page: Page;
  private readonly cdp: CDPSession;
  private constructor(page: Page, cdp: CDPSession) {
    this.page = page;
    this.cdp = cdp;
  }

  static async on(page: Page): Promise<Finger> {
    return new Finger(page, await page.context().newCDPSession(page));
  }

  async touch(kind: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number): Promise<void> {
    const touchPoints = kind === 'touchEnd' ? [] : [{x, y}];
    await this.cdp.send('Input.dispatchTouchEvent', {type: kind, touchPoints});
  }

  /** Finger moves from y0 to y1, one step per `pause` ms. */
  async swipe(x: number, y0: number, y1: number, steps = 12, pause = 16): Promise<void> {
    await this.touch('touchStart', x, y0);
    for (let i = 1; i <= steps; i++) {
      await this.touch('touchMove', x, y0 + (y1 - y0) * i / steps);
      await this.page.waitForTimeout(pause);
    }
    await this.touch('touchEnd', x, y1);
  }
}

export type Box = {left: number; top: number; right: number; bottom: number};

export function box(page: Page, selector: string): Promise<Box> {
  return page.evaluate(selector => {
    const r = document.querySelector(selector)!.getBoundingClientRect();
    return {left: r.left, top: r.top, right: r.right, bottom: r.bottom};
  }, selector);
}
