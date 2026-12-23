// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {WebSocketRoute} from 'playwright-core';
import {Batch0Mesh, skip} from './browser-fixtures/batch0-harness.ts';
import {Agents, pageDoc, refreshPage, showLayout, waitLayout, webId} from './browser-fixtures/batch0-session-documents.ts';

declare const inventoryObserved: boolean;
declare const restoringWorkspace: boolean;
declare const paneTargets: {identity(id: string): {created: number}|null};
declare const controlInstance: string|null;
declare const controlProjection: Record<string, unknown[]>;
declare const controlOpenFresh: boolean;
declare const data: {sessionRequests?: {id: string}[]};
declare const lastOpen: number|null;

test('control snapshots deduplicate opens, preserve incarnation and supersede stale inventory across reconnects',
  {skip, timeout: 60_000}, async () => {
    const mesh = new Batch0Mesh();
    try {
      await mesh.start();
      const page = await mesh.page();
      const agents = new Agents(mesh, mesh.homeDir());
      await agents.start('control');
      const sockets: WebSocketRoute[] = [];
      let connected!: (socket: WebSocketRoute) => void;
      let nextSocket = new Promise<WebSocketRoute>(resolve => {connected = resolve;});
      await page.routeWebSocket('**/ws/control/events', socket => {
        sockets.push(socket);
        connected(socket);
        nextSocket = new Promise<WebSocketRoute>(resolve => {connected = resolve;});
      });
      const firstConnection = nextSocket;
      await showLayout(page, mesh, ['control']);
      await page.waitForFunction(() => inventoryObserved && !restoringWorkspace && paneTargets.identity('control') !== null);
      const socket = await firstConnection;
      const created = await page.evaluate(() => paneTargets.identity('control')!.created);
      const old = pageDoc(mesh.homeDir(), 'old-control', 'old');
      const first = pageDoc(mesh.homeDir(), 'first-control', 'first');
      const second = pageDoc(mesh.homeDir(), 'second-control', 'second');
      const opens = (target: string, seq: number, identity: number, at = Date.now() / 1000) =>
        ({kind: 'file', session: 'control', target, seq, at, identity});
      const send = (connection: WebSocketRoute, instance: string, fields: object) =>
        connection.send(JSON.stringify({type: 'control', instance, now: Date.now() / 1000, ...fields}));

      const views: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/view' && request.method() === 'POST') views.push(request.postData() ?? '');
      });
      send(socket, 'fixture-one', {opens: [opens(old, 99, created, Date.now() / 1000 - 3600)], sessionRequests: []});
      await page.waitForFunction(() => controlInstance === 'fixture-one' && lastOpen === 99);
      assert.equal(views.length, 0, 'an open requested before this page started is not replayed');

      const entries = [opens(old, 100, created + 1), opens(first, 101, created)];
      send(socket, 'fixture-one', {opens: entries, sessionRequests: [{id: 'current'}]});
      await waitLayout(page, ['control', webId(first)]);
      await page.waitForFunction(() => lastOpen === 101 && data.sessionRequests?.[0]?.id === 'current');
      assert.deepEqual(views.map(view => JSON.parse(view).target), [first], 'wrong incarnation never opens');

      // Replaying the same queue and an older inventory must not open another frame
      // or erase the control field. An omitted projection is temporarily unavailable.
      send(socket, 'fixture-one', {opens: entries});
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch();
        const json = await response.json();
        await route.fulfill({response, json: {...json, opens: [opens(old, 999, created)], sessionRequests: [{id: 'stale'}]}});
      });
      await refreshPage(page);
      assert.equal(await page.evaluate(() => data.sessionRequests?.[0]?.id), 'current');
      assert.equal(views.length, 1);

      const reconnect = nextSocket;
      socket.close({code: 1012, reason: 'restart'});
      const resumed = await reconnect;
      assert.equal(await page.evaluate(() => controlOpenFresh), false, 'no fresh open projection before reconnect receipt');
      send(resumed, 'fixture-one', {opens: entries});
      await page.waitForFunction(() => controlOpenFresh && controlProjection.opens?.length === 2);
      await refreshPage(page);
      assert.equal(await page.evaluate(() => data.sessionRequests?.[0]?.id), 'current');
      assert.equal(views.length, 1);

      // A fresh server instance may number its queue below the old cursor.
      send(resumed, 'fixture-two', {opens: [opens(second, 1, created)]});
      await page.waitForFunction(() => controlInstance === 'fixture-two' && lastOpen === 1);
      await waitLayout(page, ['control', webId(second)]);
      assert.deepEqual(await page.evaluate(() => data.sessionRequests), [], 'old instance projection is cleared');
      assert.deepEqual(views.map(view => JSON.parse(view).target), [first, second]);
      assert.equal(sockets.length, 2);
    } finally {await mesh.stop();}
  });
