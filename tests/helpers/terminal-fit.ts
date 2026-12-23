// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {Page} from 'playwright-core';

declare const active: any;
type FitWindow = Window & {termFitStable?: {rows: number; cols: number; viewport: number} | null};

/** Wait until xterm has applied the dimensions measured from its current layout. */
export async function waitForTermFit(page: Page) {
  await page.evaluate(() => { (window as FitWindow).termFitStable = null; });
  await page.waitForFunction(() => {
    const state = window as FitWindow;
    const size = active.fitSize();
    if (!size || active.term.rows !== size.rows || active.term.cols !== size.cols) {
      state.termFitStable = null;
      return false;
    }
    const element = active.term._core._viewport._scrollableElement.getScrollPosition();
    const lineHeight = active.termEl.querySelector('.xterm-screen').clientHeight / active.term.rows;
    const viewport = active.term.buffer.active.viewportY;
    if (!Number.isFinite(lineHeight) || lineHeight <= 0 || Math.abs(element.scrollTop / lineHeight - viewport) >= 1) {
      state.termFitStable = null;
      return false;
    }
    const previous = state.termFitStable;
    state.termFitStable = {rows: size.rows, cols: size.cols, viewport};
    return previous?.rows === size.rows && previous?.cols === size.cols && previous?.viewport === viewport;
  });
}
