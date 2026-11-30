// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Helpers of the whiteboard browser tests (ported from tests/browser/test_whiteboard.py).
import assert from 'node:assert/strict';
import type {FrameLocator, Page} from 'playwright-core';
import type {Batch0Mesh} from './batch0-harness.ts';
import {goto} from './batch0-harness.ts';

// app.js script-scope bindings, used inside page functions.
export type BoardPane = {id: string};
declare const panes: BoardPane[];
declare const active: BoardPane;
declare const localMesh: Promise<unknown>;

export type BoardDocument = {elements: {type: string; id?: string}[]; appState: unknown; files: unknown; version: number};

export async function open_mesh(page: Page, mesh: Batch0Mesh, name: string, viewport?: {width: number; height: number}): Promise<void> {
  if (viewport) await page.setViewportSize(viewport);
  await mesh.signInContext(page.context());
  await goto(page, `${mesh.base}/#${name}`);
  await page.waitForFunction(id => panes.length === 1 && panes[0]!.id === id, name);
  // Panes open before the first listing; that listing is the board-signal baseline.
  await page.evaluate(() => localMesh.then(() => undefined));
}

/** The list is drawn on the next animation frame after a listing: wait for the drawn row. */
export async function waitBadge(page: Page, name: string, shown: boolean): Promise<void> {
  await page.waitForFunction(([id, wanted]) => {
    const row = document.querySelector(`.item[data-id="${id}"]`);
    return row !== null && (row.querySelector('.board-badge') !== null) === wanted;
  }, [name, shown] as const);
}

export async function openBoard(page: Page, name: string): Promise<FrameLocator> {
  await page.locator('[data-act="board"]').click();
  await page.waitForFunction(id => panes.some(pane => pane.id === id), `board:${name}`);
  return page.frameLocator('iframe.web:not([hidden])');
}

/** A real drawing, through Excalidraw's toolbar and pointer events (the `r` shortcut does not select the tool in headless Chromium). */
export async function drawRectangle(page: Page, frame: FrameLocator): Promise<void> {
  await frame.locator("[data-testid='toolbar-rectangle']").check({force: true});
  const box = await frame.locator('canvas').last().boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + 180, box.y + 180);
  await page.mouse.down();
  await page.mouse.move(box.x + 260, box.y + 260, {steps: 8});
  await page.mouse.up();
}

export async function boardDocument(mesh: Batch0Mesh, name: string): Promise<BoardDocument> {
  return mesh.ok<BoardDocument>('GET', `/api/board/${name}`);
}

/** Poll the stored document from Node: a page-side poll of an async predicate is never awaited. */
export async function waitForBoard(mesh: Batch0Mesh, name: string, ready: (document: BoardDocument) => boolean, seconds = 5): Promise<BoardDocument> {
  let document: BoardDocument | undefined;
  for (let i = 0; i < seconds * 10; i++) {
    document = await boardDocument(mesh, name);
    if (ready(document)) return document;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new assert.AssertionError({message: `board never reached the expected state, last seen: ${JSON.stringify(document)}`});
}

export async function requestBoardOpen(mesh: Batch0Mesh, name: string): Promise<void> {
  const token = await mesh.sessionToken(name);
  assert.deepEqual(await mesh.ok('POST', '/api/board/@self/open', undefined, {session: token}), {ok: true});
}

export async function requestBoardRefresh(mesh: Batch0Mesh, name: string): Promise<void> {
  const token = await mesh.sessionToken(name);
  assert.deepEqual(await mesh.ok('POST', '/api/board/@self/refresh', undefined, {session: token}), {ok: true});
}

/** The write the board MCP bridge makes: the session's own token on the @self route. */
export async function agentPutBoard(mesh: Batch0Mesh, name: string, document: unknown): Promise<{version: number}> {
  return mesh.ok('PUT', '/api/board/@self', document, {session: await mesh.sessionToken(name)});
}

export async function waitGone(mesh: Batch0Mesh, name: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (!(await mesh.hostList()).some(session => session.name === name)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new assert.AssertionError({message: `${name} was not reaped`});
}

/** The server settings that make a listing complete when it is first read (as mesh-server-lib.ts sets them for the Node tests). */
export const COMPLETE_LISTINGS = {MESH_SESSIONS_WAIT: '60', MESH_TEST_SESSIONS_COMPLETE: '1'};
