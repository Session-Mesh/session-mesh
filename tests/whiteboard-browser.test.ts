// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The locally bundled Excalidraw board remains an adjacent private Mesh pane.
// Replaces tests/browser/test_whiteboard.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, test} from 'node:test';
import type {Route} from 'playwright-core';
import {Batch0Mesh, skip, ui, type DialogPage} from './browser-fixtures/batch0-harness.ts';
import {COMPLETE_LISTINGS, agentPutBoard, boardDocument, drawRectangle, openBoard, open_mesh, requestBoardOpen,
  requestBoardRefresh, waitBadge, waitForBoard, waitGone} from './browser-fixtures/batch0-whiteboard.ts';

type Pane = {id: string};
declare const panes: Pane[];
declare const active: Pane;
declare function refresh(): Promise<void>;
declare function setActive(pane: Pane | undefined): void;

describe('whiteboard', {skip}, () => {
  let mesh: Batch0Mesh;
  let page: DialogPage;
  let home: string;
  beforeEach(async () => {
    mesh = new Batch0Mesh(COMPLETE_LISTINGS);
    await mesh.start();
    home = mesh.homeDir();
    page = await mesh.page();
  });
  afterEach(async () => { await mesh.stop(); });

  const start = async (name = 'board-ui'): Promise<string> => { await mesh.start_shell(name, home); return name; };
  const paneIds = () => page.evaluate(() => panes.map(pane => pane.id));
  const hasPane = (id: string) => page.evaluate(wanted => panes.some(pane => pane.id === wanted), id);
  const remoteDocument = {elements: [{id: 'remote', type: 'rectangle'}], appState: {}, files: {}, version: 0};

  test('board is next to its terminal and uses only local assets', {timeout: 90000}, async () => {
    const name = await start();
    await open_mesh(page, mesh, name);
    const requests: string[] = [];
    page.on('request', request => requests.push(request.url()));
    const frame = await openBoard(page, name);
    await frame.locator('.excalidraw').waitFor();
    assert.deepEqual(await paneIds(), [name, `board:${name}`]);
    assert.equal(await frame.locator('.board-status').textContent(), ui('board.saved'));
    const bad = requests.filter(url => !(url.startsWith(mesh.base) || url.startsWith('data:') || url.startsWith('blob:')));
    assert.deepEqual(bad, []);
  });

  test('board is active on phone and back returns to terminal', {timeout: 90000}, async () => {
    const name = await start('board-phone');
    await open_mesh(page, mesh, name, {width: 390, height: 800});
    const frame = await openBoard(page, name);
    await frame.locator('.excalidraw').waitFor();
    assert.equal(await page.evaluate(() => active.id), `board:${name}`);
    await page.locator('[data-act="back"]').click();
    await page.waitForFunction(id => active.id === id, name);
  });

  test('agent board open is scoped and never reloads an open board', {timeout: 90000}, async () => {
    // The malformed queue entries below are injected through the listing.
    await page.routeWebSocket('**/ws/control/events', socket => socket.close());
    const shown = await start('board-agent-shown');
    const hidden = await start('board-agent-hidden');
    await open_mesh(page, mesh, shown);
    assert.equal(await page.evaluate(() => active.id), shown);
    await requestBoardOpen(mesh, shown);
    await page.evaluate(() => refresh());
    await page.waitForFunction(id => panes.some(pane => pane.id === id), `board:${shown}`);
    assert.equal(await page.evaluate(() => active.id), shown);
    const frame = page.locator('iframe.web:not([hidden])');
    const before = await frame.getAttribute('src');
    await requestBoardOpen(mesh, shown);   // same 12-second server request: no new navigation
    await page.evaluate(() => refresh());
    assert.equal(await frame.getAttribute('src'), before);
    await requestBoardOpen(mesh, hidden);
    await page.evaluate(() => refresh());
    assert.equal(await hasPane(`board:${hidden}`), false);
    // Only the closed server-authored union member can request a board. Neither an unknown action
    // nor a board record with an extra field controls the PWA. The server's open queue is process
    // state with no route that writes such records, so they are injected into the listing the page
    // reads (its `opens` field), which is where the PWA decodes them.
    const beforePanes = await paneIds();
    await page.route('**/api/sessions*', async (route: Route) => {
      const response = await route.fetch();
      const body = await response.json() as {opens: unknown[]};
      body.opens.push(
        {kind: 'anything-else', seq: 10 ** 30, at: 0, session: shown},
        {kind: 'board-open', seq: 10 ** 30 + 1, at: 0, session: shown, extra: true});
      await route.fulfill({response, json: body});
    });
    await page.evaluate(() => refresh());
    assert.deepEqual(await paneIds(), beforePanes);
    assert.equal(await frame.getAttribute('src'), before);
    assert.equal(await page.evaluate(() => active.id), shown);
  });

  test('board update badge is local and opens only after a human click', {timeout: 90000}, async () => {
    const name = await start('board-badge');
    // This retained server hint predates this browser. Its first listing must establish a baseline,
    // not make every existing board look newly changed. (The board write publishes the reference.)
    await mesh.ok('PUT', `/api/board/${name}`, {elements: [], appState: {}, files: {}, version: 0});
    await open_mesh(page, mesh, name, {width: 390, height: 800});
    await waitBadge(page, name, false);
    // This is a later server reference, so it becomes a local visual hint.
    await mesh.ok('PUT', `/api/board/${name}`, {elements: [], appState: {}, files: {}, version: 1});
    await page.evaluate(() => refresh());
    await waitBadge(page, name, true);
    assert.equal(await page.locator('[data-act="board"].board-modified').count(), 1);
    assert.equal(await hasPane('board:board-badge'), false);
    await page.locator('[data-act="board"]').click();
    await page.waitForFunction(() => active.id === 'board:board-badge');
    await waitBadge(page, name, false);
    assert.equal(await page.locator('[data-act="board"].board-modified').count(), 0);
  });

  test('reused session name drops its old board badge', {timeout: 90000}, async () => {
    const name = await start('board-reused');
    await open_mesh(page, mesh, name);
    await mesh.ok('PUT', `/api/board/${name}`, {elements: [], appState: {}, files: {}, version: 0});
    await page.evaluate(() => refresh());
    await waitBadge(page, name, true);
    assert.deepEqual(await mesh.hostKill(name), {ok: true});
    await waitGone(mesh, name);
    assert.equal(await start(name), name);
    await page.evaluate(() => refresh());
    await waitBadge(page, name, false);
  });

  test('board save and reload uses the versioned relative API', {timeout: 90000}, async () => {
    page.setDefaultTimeout(5000);
    const name = await start('board-save');
    await open_mesh(page, mesh, name);
    let frame = await openBoard(page, name);
    await page.evaluate(() => setActive(panes.find(pane => pane.id === 'board:board-save')));
    await frame.locator('.excalidraw').waitFor();
    await frame.locator('.board-status').getByText(ui('board.saved')).waitFor();
    // Draw through Excalidraw itself: its onChange, serialization and the debounced relative API write.
    await drawRectangle(page, frame);
    await waitForBoard(mesh, 'board-save', document => document.version === 1 && document.elements.length === 1);
    await page.locator('.pane.active [data-act="more"]').click();
    await page.getByRole('menuitem', {name: ui('paneActions.action.reload')}).click();
    frame = page.frameLocator('iframe.web:not([hidden])');
    await frame.locator('.excalidraw').waitFor();
    await waitForBoard(mesh, 'board-save', document => document.version === 1 && document.elements[0]!.type === 'rectangle');
    // Reloading a non-empty board must not write it back as a new revision.
    await page.waitForTimeout(1500);
    assert.equal((await boardDocument(mesh, 'board-save')).version, 1);
  });

  test('remote board replace never overwrites an open stale board', {timeout: 90000}, async () => {
    // A stale browser scene stops locally and offers, but never forces, reload.
    page.setDefaultTimeout(5000);
    const name = await start('board-conflict');
    await open_mesh(page, mesh, name);
    const frame = await openBoard(page, name);
    await frame.locator('.excalidraw').waitFor();
    // The same CAS replacement an agent MCP call performs while the browser iframe still has version zero.
    await mesh.ok('PUT', `/api/board/${name}`, remoteDocument);
    await drawRectangle(page, frame);
    const warning = frame.getByRole('alert');
    await warning.getByText(ui('board.conflictMessage')).waitFor();
    assert.equal(await warning.getByRole('button', {name: ui('board.reloadRemote')}).count(), 1);
    // The attempted save was rejected by CAS: the remote document is intact.
    assert.deepEqual(await boardDocument(mesh, name), {...remoteDocument, version: 1});
    // Reload is an explicit human choice; only then is the local canvas replaced.
    await warning.getByRole('button', {name: ui('board.reloadRemote')}).click();
    await frame.locator('.board-status').getByText(ui('board.saved')).waitFor();
  });

  test('an agent write refreshes a clean open board without a click', {timeout: 90000}, async () => {
    const name = await start('board-agent-write');
    await open_mesh(page, mesh, name);
    const frame = await openBoard(page, name);
    await frame.locator('.excalidraw').waitFor();
    await frame.locator('.board-status').getByText(ui('board.saved')).waitFor();
    const iframe = page.locator('iframe.web:not([hidden])');
    const before = await iframe.getAttribute('src');
    assert.equal((await agentPutBoard(mesh, name, remoteDocument)).version, 1);
    await page.evaluate(() => refresh());
    await frame.locator('.board-status').getByText(ui('board.updatedByAgent')).waitFor();
    assert.equal(await frame.getByRole('alert').count(), 0);
    assert.equal(await iframe.getAttribute('src'), before);   // refreshed in place, never navigated
    await page.waitForTimeout(1500);
    assert.equal((await boardDocument(mesh, name)).version, 1);   // nothing written back
    // The pane now holds the agent's scene and its version: a drawing saves on top of it instead of
    // conflicting, and the stored scene has both elements.
    await drawRectangle(page, frame);
    const document = await waitForBoard(mesh, name, stored => stored.version === 2);
    assert.equal(document.elements.length, 2);
    assert.equal(await frame.getByRole('alert').count(), 0);
  });

  test('agent refresh offer never navigates or replaces a board without click', {timeout: 90000}, async () => {
    // With a write of the person's own still in flight, a refresh stays an offer.
    const name = await start('board-refresh');
    await open_mesh(page, mesh, name);
    const frame = await openBoard(page, name);
    await frame.locator('.excalidraw').waitFor();
    await frame.locator('.board-status').getByText(ui('board.saved')).waitFor();
    const held: Route[] = [];
    const pattern = `**/api/board/${name}`;
    await page.route(pattern, async route => {
      if (route.request().method() === 'PUT') held.push(route);   // neither answered nor forwarded: the save stays in flight
      else await route.continue();
    });
    await drawRectangle(page, frame);
    for (let i = 0; i < 50 && held.length === 0; i++) await page.waitForTimeout(100);
    assert.ok(held.length > 0, 'the drawing never reached the save');
    const iframe = page.locator('iframe.web:not([hidden])');
    const before = await iframe.getAttribute('src');
    await requestBoardRefresh(mesh, name);
    await page.evaluate(() => refresh());
    const offer = frame.getByRole('alert');
    await offer.getByText(ui('board.refreshOffer')).waitFor();
    assert.equal(await iframe.getAttribute('src'), before);
    await offer.getByRole('button', {name: ui('board.keepDrawing')}).click();
    assert.equal(await frame.getByRole('alert').count(), 0);
    for (const route of held) await route.abort();
    await page.unroute(pattern);
  });

  test('accepting refresh cancels a pending local debounce', {timeout: 90000}, async () => {
    const name = await start('board-refresh-debounce');
    await open_mesh(page, mesh, name);
    const frame = await openBoard(page, name);
    await frame.locator('.excalidraw').waitFor();
    await mesh.ok('PUT', `/api/board/${name}`, remoteDocument);
    // Schedule a stale owner write, but accept the agent's refresh offer before its 550 ms debounce
    // can fire. The remote v1 must remain intact after it.
    await drawRectangle(page, frame);
    await requestBoardRefresh(mesh, name);
    await page.evaluate(() => refresh());
    const offer = frame.getByRole('alert');
    await offer.getByRole('button', {name: ui('board.reloadRemote')}).click();
    await frame.locator('.board-status').getByText(ui('board.saved')).waitFor();
    await page.waitForTimeout(700);
    assert.deepEqual(await boardDocument(mesh, name), {...remoteDocument, version: 1});
    assert.equal(await frame.getByRole('alert').count(), 0);
  });

  test('an idle open board never bumps its version', {timeout: 90000}, async () => {
    // Every bump is a write an agent holding the previous version loses to with a 409.
    const name = await start('board-idle');
    await open_mesh(page, mesh, name);
    const frame = await openBoard(page, name);
    await frame.locator('.excalidraw').waitFor();
    await frame.locator('.board-status').getByText(ui('board.saved')).waitFor();
    await page.waitForTimeout(3000);   // several 550 ms debounce periods
    assert.equal((await boardDocument(mesh, name)).version, 0);
  });

  test('one drawing is exactly one version', {timeout: 90000}, async () => {
    const name = await start('board-one-draw');
    await open_mesh(page, mesh, name);
    const frame = await openBoard(page, name);
    await page.evaluate(id => setActive(panes.find(pane => pane.id === `board:${id}`)), name);
    await frame.locator('.excalidraw').waitFor();
    await frame.locator('.board-status').getByText(ui('board.saved')).waitFor();
    await drawRectangle(page, frame);
    await waitForBoard(mesh, name, document => document.version >= 1);
    await page.waitForTimeout(3000);   // several 550 ms debounce periods
    const document = await boardDocument(mesh, name);
    assert.equal(document.version, 1);
    assert.deepEqual(document.elements.map(element => element.type), ['rectangle']);
  });
});
