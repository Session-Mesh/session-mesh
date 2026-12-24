// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Check the renderer and the private hooks Mesh depends on before a vendor update.
import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {launch, skip} from './browser-fixtures/batch3-desk.ts';

test('xterm supports fitting, pixel scroll, replay state and disposal', {skip}, async () => {
  const vendor = path.resolve(process.env.MESH_XTERM_CANDIDATE || 'static/vendor');
  const browser = await launch();
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 800}, hasTouch: true});
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent('<div id="host" style="width:360px;height:340px"></div>');
    await page.addStyleTag({path: path.join(vendor, 'xterm.css')});
    for (const name of ['xterm.min.js', 'addon-fit.min.js'])
      await page.addScriptTag({path: path.join(vendor, name)});
    const result = await page.evaluate(async () => {
      // The UMD bundles expose these constructors on the page.
      const api = window as unknown as {Terminal: new () => any; FitAddon: {FitAddon: new () => any}};
      const term = new api.Terminal(), fit = new api.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(document.querySelector('#host'));
      fit.fit();
      const write = (s: string) => new Promise<void>(resolve => term.write(s, resolve));
      await write('row\r\n'.repeat(100) + 'end');
      const core = term._core, handler = core._inputHandler;
      const hooks = [core.coreService.onUserInput, handler._parser.parse, handler._parser.reset,
        handler._utf8Decoder.clear, handler._utf8Decoder.decode, handler._stringDecoder.clear];
      const ready = hooks.every(fn => typeof fn === 'function') && typeof handler._parseStack.paused === 'boolean';
      const buffer = term.buffer.active;
      const base = buffer.baseY;
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await frame();
      await frame();
      core._viewport.scrollLines(-2.25);
      const moved = base - buffer.viewportY;
      const pixels = core._viewport._scrollableElement.getScrollPosition().scrollTop;
      const height = document.querySelector<HTMLElement>('.xterm-screen')!.clientHeight / term.rows;
      const fractional = Math.abs(pixels / height - buffer.viewportY) > 0.1;
      term.scrollToBottom();
      const bottom = buffer.viewportY === base;
      await write('\x1b[?1049hTUI');
      const alternate = term.buffer.active.type === 'alternate';
      await write('\x1b[?1049l');
      const restored = term.buffer.active === buffer && buffer.getLine(base + buffer.cursorY).translateToString(true) === 'end';
      const scrollbar = !!document.querySelector('.xterm :is(.scrollbar.vertical, .xterm-scrollbar.xterm-vertical)');
      term.reset();
      term.dispose();
      await frame();
      await frame();
      return {ready, moved, fractional, bottom, alternate, restored, scrollbar, fitted: base > 0 && base < 100};
    });
    assert.deepEqual(result, {ready: true, moved: 2, fractional: true, bottom: true, alternate: true,
      restored: true, scrollbar: true, fitted: true});
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
