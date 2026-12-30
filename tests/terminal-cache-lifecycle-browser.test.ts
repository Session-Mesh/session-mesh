// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test, harness} from '../checks/dictation-browser-fixture.ts';
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any, panes: any[], meshPageCache: any, paneTargets: any;
declare function addPane(name: string): any;
declare function refresh(): Promise<unknown>;

for (const focus of ['unchanged', 'filter']) test(`second suspension preserves pending B, with ${focus} latest focus`, async () => {
  await harness(async (page, api) => {
    await page.evaluate(() => {addPane('B');});
    await page.waitForFunction(() => active.id === 'B' && active.conn?.terminal?.isOpen() && !active.conn.draining && !active.conn.replaying);
    await page.locator('.pane.active .xterm-helper-textarea').focus();
    let release!: () => void, entered!: () => void, finished!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const seen = new Promise<void>(resolve => {entered = resolve;});
    const done = new Promise<void>(resolve => {finished = resolve;});
    let first = true;
    await page.route('**/api/sessions', async route => {
      if (first) {first = false; entered(); await gate;}
      try {await route.fulfill({json: api.inventory});} finally {finished();}
    });
    try {
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
        window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
      });
      await seen;
      await page.evaluate(() => panes.find(p => p.id === 'A').show('A'));
      await page.waitForFunction(() => panes.find(p => p.id === 'A').conn?.terminal?.isOpen());
      if (focus === 'filter') {await page.locator('#filter').focus(); await page.keyboard.type('search');}
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true})));
      assert.deepEqual(await page.evaluate(() => meshPageCache.bindings.map((b: any) => [b.id, b.created])), [['A', 1], ['B', 2]]);
      release(); await done;
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})));
      await page.waitForFunction(() => panes.every(p => p.conn?.terminal?.isOpen() && !p.conn.replayPending && !p.conn.replaying && !p.conn.draining) && meshPageCache === null);
      assert.equal(await page.evaluate(() => panes.find(p => p.id === 'B').conn.created), 2);
      if (focus === 'filter') {
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'filter', 'retained B identity must not retain its first suspension focus');
        await page.evaluate(() => {
          const w = window as any;
          w.sent = [];
          for (const p of panes) {
            const send = localTerminalSockets.get(p.conn.terminal).send.bind(localTerminalSockets.get(p.conn.terminal));
            localTerminalSockets.get(p.conn.terminal).send = (data: any) => {if (typeof data !== 'string') w.sent.push(new TextDecoder().decode(data)); send(data);};
          }
        });
        await page.keyboard.type('z');
        assert.equal(await page.locator('#filter').inputValue(), 'searchz');
        assert.deepEqual(await page.evaluate(() => (window as any).sent), []);
      } else assert.equal(await page.evaluate(() => document.activeElement === active.term.textarea), true);
    } finally {release(); await page.unrouteAll({behavior: 'wait'});}
  }, false, 'en');
});

test('observed unknown created preserves original positive cached identity without a legacy socket', async () => {
  await harness(async (page, api, sockets) => {
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true})));
    delete (api.inventory.mesh.find(s => s.name === 'A') as any).created;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})));
    await page.waitForFunction(() => paneTargets.identity('A')?.created === null);
    assert.equal(await page.evaluate(() => active.conn), null);
    assert.equal(await page.evaluate(() => meshPageCache.bindings[0].created), 1);
    assert.equal(sockets.get('A')!.length, 1);
    await page.evaluate(() => refresh());
    assert.equal(await page.evaluate(() => active.conn), null, 'generic refresh cannot select a legacy unknown incarnation');
    assert.equal(sockets.get('A')!.length, 1);
    api.inventory.mesh.find(s => s.name === 'A')!.created = 1;
    await page.evaluate(() => refresh());
    await page.waitForFunction(() => active.conn?.terminal?.isOpen() && !active.conn.replayPending && !active.conn.replaying && !active.conn.draining);
    assert.equal(sockets.get('A')!.length, 2);
    assert.equal(new URL(sockets.get('A')![1].url()).searchParams.get('created'), '1');
    assert.equal(await page.evaluate(() => meshPageCache), null);
  }, false, 'en');
});

// A retained terminal name can still refer to the pre-suspension inventory.
// Hold the first resumed inventory and deliver a real control frame as soon as
// the browser connects. Visibility and online callbacks can also initiate it.
declare const lastOpen: number|null;
declare const controlInstance: string|null;
declare const controlProjection: {opens?: unknown[]};

for (const state of ['same', 'replaced', 'unknown']) test(`cache resume checks the anchor before control opens (${state})`, async () => {
  await harness(async (page, api) => {
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true})));
    const sockets: string[] = [];
    await page.routeWebSocket('**/ws/control/events', socket => {
      sockets.push('connected');
      const now = Date.now() / 1000;
      socket.send(JSON.stringify({type: 'control', instance: 'resume-fixture', now, opens: [
        {kind: 'file', session: 'A', target: '/synthetic.html', seq: 10, at: now, identity: 1},
      ]}));
    });
    let unblock!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => {unblock = resolve;});
    const held = new Promise<void>(resolve => {entered = resolve;});
    const row = api.inventory.mesh.find(row => row.name === 'A')!;
    if (state === 'replaced') row.created = 9;
    if (state === 'unknown') delete (row as any).created;
    await page.route('**/api/sessions*', async route => {
      entered();
      await gate;
      await route.fulfill({json: api.inventory});
    });
    try {
      await page.evaluate(() => {
        (window as any).received = [];
        (window as any).openWeb = (target: string) => (window as any).received.push(target);
        window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}));
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await held;
      await page.waitForFunction(() => controlInstance === 'resume-fixture' && controlProjection.opens?.length === 1);
      assert.deepEqual(await page.evaluate(() => (window as any).received), []);
      assert.equal(await page.evaluate(() => lastOpen), 0);
      unblock();
      await page.waitForFunction(() => !meshPageCache?.awaitingControlInventory);
      if (state === 'unknown') {
        assert.deepEqual(await page.evaluate(() => (window as any).received), []);
        assert.equal(await page.evaluate(() => lastOpen), 0);
        row.created = 1;
        await page.evaluate(() => refresh());
      }
      await page.waitForFunction(() => lastOpen === 10);
      await page.evaluate(() => refresh());
      assert.equal(sockets.length, 2, 'pageshow connects and online replaces the socket');
      assert.deepEqual(await page.evaluate(() => (window as any).received),
        state === 'replaced' ? [] : ['/synthetic.html'], 'only the confirmed original receives the open once');
    } finally {unblock(); await page.unrouteAll({behavior: 'wait'});}
  }, false, 'en');
});
