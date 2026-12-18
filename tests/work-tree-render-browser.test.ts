// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The keyed morph used by the Projects tree: selection changes, label updates, reordering and focus retention,
// without a running mesh service. MESH_CHROMIUM is required (MESH_REQUIRE_BROWSER=1 makes absence a failure).
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { REPO, skip } from './terminal-browser-lib.ts';
import { chromiumLaunchOptions } from './helpers/browser-launch.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const unavailable = skip || (!process.env.MESH_REQUIRE_BROWSER && !CHROMIUM ? 'MESH_CHROMIUM is required' : false);

describe('the keyed morph used by the Projects tree', { skip: unavailable }, () => {
  let browser: Awaited<ReturnType<typeof chromium.launch>>;
  let bundle = '';

  before(async () => {
    const result = await build({ absWorkingDir: REPO, entryPoints: ['static/keyed-render.ts'], bundle: true,
      format: 'iife', globalName: 'meshKeyedRender', target: ['es2022'], write: false });
    bundle = result.outputFiles[0]!.text;
    browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox']));
  });
  after(async () => { await browser?.close(); });

  test('keeps keyed rows and focus through reorder, updates renamed text and removes stale attributes', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent('<ul id="tree"><li data-key="alpha" aria-label="Old alpha" title="stale" tabindex="0"><span class="name">Old name</span></li><li data-key="bravo" aria-label="Bravo" tabindex="0"><button>Focus</button></li><li data-key="charlie" aria-label="Charlie" tabindex="0"><span class="name">Charlie</span></li></ul>');
      await page.addScriptTag({ content: bundle });
      const result = await page.evaluate(() => {
        const api = (window as unknown as { meshKeyedRender: { morphChildren: (target: Element, source: Element,
          config: { keyAttributes: readonly string[]; isLeaf: (element: Element) => boolean }) => number } }).meshKeyedRender;
        const target = document.querySelector<HTMLElement>('#tree')!;
        const before = new Map([...target.children].map(element => [(element as HTMLElement).dataset.key!, element]));
        const alpha = before.get('alpha')! as HTMLElement;
        let clicks = 0;
        alpha.addEventListener('click', () => clicks++);
        const focused = before.get('bravo')!.querySelector('button')!;
        focused.focus();

        const next = document.createElement('ul');
        next.innerHTML = '<li data-key="charlie" aria-label="Charlie" tabindex="0"><span class="name">Charlie</span></li><li data-key="bravo" aria-label="Bravo" tabindex="0"><button>Focus</button></li><li data-key="alpha" aria-label="Renamed alpha" tabindex="0"><span class="name">Renamed</span></li>';
        api.morphChildren(target, next, { keyAttributes: ['data-key'], isLeaf: () => false });
        alpha.click();
        return {
          order: [...target.children].map(element => (element as HTMLElement).dataset.key),
          retained: [...before].every(([key, element]) => target.querySelector(`[data-key="${key}"]`) === element),
          focused: document.activeElement === focused,
          alphaLabel: alpha.getAttribute('aria-label'),
          alphaTitle: alpha.getAttribute('title'),
          alphaText: alpha.querySelector('.name')?.textContent,
          alphaClicks: clicks,
        };
      });
      assert.deepEqual(result, { order: ['charlie', 'bravo', 'alpha'], retained: true, focused: true,
        alphaLabel: 'Renamed alpha', alphaTitle: null, alphaText: 'Renamed', alphaClicks: 1 });
    } finally { await page.close(); }
  });
});
