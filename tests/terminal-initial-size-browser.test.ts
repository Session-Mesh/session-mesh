// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test, harness} from '../checks/dictation-browser-fixture.ts';

// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;

test('the initial owner-none snapshot does not duplicate a claim, but a later release still claims', async () => {
  await harness(async (page, _api, sockets, writes) => {
    await page.waitForFunction(() => !active.conn.autoRedraw && !active.conn.initialFollow
      && !active.conn.replayPending && !active.conn.replaying && !active.conn.draining);
    assert.ok(writes.get('A:0')?.some(data => typeof data === 'string'
      && JSON.parse(data).t === 'r' && (JSON.parse(data).size ?? 'claim') === 'claim'),
    'an initial claim was sent before the first owner snapshot');
    const size = await page.evaluate(() => {
      (window as any).sizeClaims = [];
      const socket = localTerminalSockets.get(active.conn.terminal), send = socket.send.bind(socket);
      socket.send = (data: any) => {
        if (typeof data === 'string' && JSON.parse(data).t === 'r') (window as any).sizeClaims.push(JSON.parse(data));
        send(data);
      };
      return {rows: active.term.rows, cols: active.term.cols};
    });
    const socket = sockets.get('A')![0]!;
    socket.send(JSON.stringify({t: 's', ...size, owner: 'none'}));
    await page.waitForFunction(() => active.conn.pty?.owner === 'none');
    assert.deepEqual(await page.evaluate(() => (window as any).sizeClaims), []);
    socket.send(JSON.stringify({t: 's', ...size, owner: 'other'}));
    await page.waitForFunction(() => active.conn.pty?.owner === 'other');
    assert.deepEqual(await page.evaluate(() => (window as any).sizeClaims), []);
    socket.send(JSON.stringify({t: 's', ...size, owner: 'none'}));
    await page.waitForFunction(() => active.conn.pty?.owner === 'none');
    assert.deepEqual(await page.evaluate(() => (window as any).sizeClaims), [{t: 'r', ...size}]);
  }, false, 'en', null);
});
