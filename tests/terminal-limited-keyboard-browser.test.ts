// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {waitFor} from './ptyhost-wire-lib.ts';
import {test, harness, dataFrames} from '../checks/dictation-browser-fixture.ts';

declare const active: any, line: HTMLTextAreaElement;
declare const paneTargets: any, paneInput: any;
const phone = {hasTouch: true, isMobile: true, viewport: {width: 390, height: 800}};

for (const preview of [false, true]) test(`limited touch input offers immediate terminal keys without submitting the saved phone draft (preview=${preview})`, async () => {
  await harness(async page => {
    if (preview) {
      await page.evaluate(() => localStorage.setItem('mesh.xtermPreview', 'true'));
      await page.reload();
      await page.waitForFunction(() => active?.conn?.terminal?.isOpen());
    }
    assert.equal(await page.evaluate(() => active.term.constructor !== (window as any).Terminal), preview);
    await page.locator('#line-text').fill('saved phone draft');
    await page.routeWebSocket('**/ws/A**', socket => {
      socket.onMessage(() => {}); socket.send(JSON.stringify({t: 'limited'})); socket.send(Buffer.alloc(0));
    });
    await page.evaluate(() => {
      (window as any).liveKeys = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data: any) {
        if (typeof data !== 'string') (window as any).liveKeys.push(new TextDecoder().decode(data));
        send.call(this, data);
      };
    });
    await page.evaluate(() => active.attach('A'));
    await page.waitForFunction(() => active.conn?.terminal?.limited && !active.conn.replayPending
      && !active.conn.replaying && !active.conn.draining);
    const button = page.locator('.pane.active .limited-keyboard');
    assert.equal(await button.count(), 1);
    assert.equal(await button.isVisible(), true);
    await button.click();
    assert.deepEqual(await page.evaluate(() => (window as any).liveKeys), [], 'activation never submits the saved draft');
    assert.deepEqual(await page.evaluate(() => ({focused: document.activeElement === active.term.textarea,
      inputMode: active.term.textarea.getAttribute('inputmode'), draft: line.value,
      bound: active.conn.terminal.isBound('A', 1), retained: active.conn.terminal.retain()})),
    {focused: true, inputMode: 'text', draft: 'saved phone draft', bound: false, retained: null});
    await page.evaluate(() => {
      const target = paneTargets.capture(active);
      (window as any).limitedCapture = target && paneInput.capture(active, target);
      if (target) paneTargets.release(target);
    });
    await page.keyboard.type('ok'); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => (window as any).liveKeys.join('')), 'ok\r');
    assert.equal(await page.evaluate(() => line.value), 'saved phone draft');
    assert.equal(await page.evaluate(() => (window as any).limitedCapture), null);
    await page.evaluate(() => active.show('B'));
    await page.waitForFunction(() => active.conn?.terminal?.isBound('B', 2));
    await page.evaluate(() => active.focus());
    assert.deepEqual(await page.evaluate(() => ({focus: document.activeElement?.id,
      inputMode: active.term.textarea.getAttribute('inputmode'), draft: line.value})),
    {focus: 'line-text', inputMode: 'none', draft: ''});
    await page.locator('#line-text').fill('draft for B');
    await page.evaluate(() => active.show('A'));
    await page.waitForFunction(() => active.conn?.name === 'A' && active.conn.terminal?.limited && !active.conn.replayPending);
    assert.equal(await page.locator('#line-text').inputValue(), 'saved phone draft');
    await page.evaluate(() => active.show('B'));
    await page.waitForFunction(() => active.conn?.terminal?.isBound('B', 2));
    assert.equal(await page.locator('#line-text').inputValue(), 'draft for B');
    assert.equal(await page.evaluate(() => (window as any).liveKeys.join('')), 'ok\r', 'switching does not submit either draft');
  }, false, 'en', {rows: 24, cols: 80}, phone);
});

test('limited touch keyboard activation waits for the current replay instead of queueing input', async () => {
  await harness(async page => {
    let release!: () => void;
    await page.routeWebSocket('**/ws/A**', socket => {
      socket.onMessage(() => {}); socket.send(JSON.stringify({t: 'limited'}));
      release = () => socket.send(Buffer.alloc(0));
    });
    await page.evaluate(() => active.attach('A'));
    await page.waitForFunction(() => active.conn?.terminal?.limited && active.conn.replayPending);
    const button = page.locator('.pane.active .limited-keyboard');
    assert.equal(await button.count(), 1);
    await button.click();
    assert.equal(await page.evaluate(() => document.activeElement === active.term.textarea), false);
    assert.equal(await page.evaluate(() => active.term.textarea.getAttribute('inputmode')), 'none');
    release();
    await page.waitForFunction(() => !active.conn.replayPending && !active.conn.replaying && !active.conn.draining);
    await button.click();
    assert.equal(await page.evaluate(() => document.activeElement === active.term.textarea), true);
  }, false, 'en', {rows: 24, cols: 80}, phone);
});

test('desktop limited terminals do not acquire a touch-only keyboard control', async () => {
  await harness(async page => {
    await page.routeWebSocket('**/ws/A**', socket => {
      socket.onMessage(() => {}); socket.send(JSON.stringify({t: 'limited'})); socket.send(Buffer.alloc(0));
    });
    await page.evaluate(() => active.attach('A'));
    await page.waitForFunction(() => active.conn?.terminal?.limited && !active.conn.replayPending
      && !active.conn.replaying && !active.conn.draining);
    assert.equal(await page.locator('.pane.active .limited-keyboard').isHidden(), true);
  }, false, 'en');
});

for (const preview of [false, true]) test('touchscreen taps deliver one mouse press and release each (preview=' + preview + ')', async () => {
  await harness(async (page, _api, sockets, writes) => {
    if (preview) {
      await page.evaluate(() => localStorage.setItem('mesh.xtermPreview', 'true'));
      await page.reload();
    }
    await page.waitForFunction(() => active?.conn?.terminal?.isOpen() && !active.conn.replayPending
      && !active.conn.replaying && !active.conn.draining);
    assert.equal(await page.evaluate(() => active.term.constructor !== (window as any).Terminal), preview);
    await page.locator('#line-text').fill('saved phone draft');
    // A synthetic full-screen application requests SGR mouse reporting.
    sockets.get('A')!.at(-1)!.send(Buffer.from('\x1b[?1049h\x1b[?1003h\x1b[?1006h'));
    await page.waitForFunction(() => active.term.modes.mouseTrackingMode === 'any');
    const screen = page.locator('.pane.active .xterm-screen');
    const mouseReports = () => dataFrames(writes).join('').match(/\x1b\[<0;\d+;\d+[Mm]/g) ?? [];
    for (let taps = 1; taps <= 2; taps++) {
      await screen.tap();
      await waitFor('terminal mouse press and release', 5000, () => mouseReports().length >= 2 * taps);
      await page.waitForFunction(() => document.activeElement === line);
      const reports = mouseReports();
      assert.deepEqual(reports.map(frame => frame.slice(-1)), Array(taps).fill(['M', 'm']).flat());
      assert.equal(await page.locator('#line-text').inputValue(), 'saved phone draft');
    }
  }, false, 'en', {rows: 24, cols: 80}, phone);
});
