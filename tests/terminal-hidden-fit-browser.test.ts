// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A pane without a layout (the Projects view hides the workspace) cannot be measured. The fit
// addon of xterm 6.0 proposes NaN then; that of 6.1 proposes its minimum, 2 columns by 1 row.
// This page gets the later answer from either version: neither a refit nor an attach made while
// the pane is hidden may resize the terminal, and once shown the pane takes its area again.
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import {type PaneView, settle, skip, TerminalMesh} from './terminal-browser-lib.ts';

type Size = {cols: number; rows: number};
declare const active: PaneView & {el: HTMLElement; fitSize(): Size | null; refit(): void; attach(name: string): void;
  fit: {proposeDimensions(): Size | undefined}; conn: {initializing: boolean; terminal: {isOpen(): boolean} | null} | null;
  term: Size & {onResize(listener: (size: Size) => void): void}};
type TestWindow = Window & {__resizes: Size[]};

describe('a hidden pane keeps its terminal size', {skip}, () => {
  const mesh = new TerminalMesh();

  before(() => mesh.start());
  after(() => mesh.stop());

  test('neither a refit nor an attach fits a pane that has no layout', async () => {
    await mesh.newShell('hidden-fit');
    const page = await mesh.openPage('hidden-fit', {width: 1440, height: 900});
    await settle(page);
    const shown = await page.evaluate(() => {
      const {fit, term} = active, propose = fit.proposeDimensions.bind(fit);
      fit.proposeDimensions = () => {
        const size = propose();
        return size && Number.isInteger(size.cols) && Number.isInteger(size.rows) ? size : {cols: 2, rows: 1};
      };
      const resizes: Size[] = (window as unknown as TestWindow).__resizes = [];
      term.onResize(({cols, rows}) => resizes.push({cols, rows}));
      return {cols: term.cols, rows: term.rows};
    });
    assert.ok(shown.cols > 2 && shown.rows > 1);

    const refitted = await page.evaluate(() => {
      active.el.style.display = 'none';
      const proposed = active.fit.proposeDimensions(), measured = active.fitSize();
      active.refit();
      return {proposed, measured, resizes: (window as unknown as TestWindow).__resizes};
    });
    assert.deepEqual(refitted, {proposed: {cols: 2, rows: 1}, measured: null, resizes: []});

    await page.evaluate(() => active.attach('hidden-fit'));
    await page.waitForFunction(() => active.conn?.initializing === false && active.conn.terminal?.isOpen());
    await settle(page);
    assert.deepEqual(await page.evaluate(() => (window as unknown as TestWindow).__resizes), []);

    const back = await page.evaluate(() => {
      active.el.style.display = '';
      active.refit();
      return {measured: active.fitSize(), term: {cols: active.term.cols, rows: active.term.rows}};
    });
    assert.deepEqual(back, {measured: shown, term: shown});
    await page.context().close();
  });
});
