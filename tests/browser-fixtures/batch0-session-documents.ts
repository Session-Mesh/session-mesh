// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Helpers of the session-documents browser tests (from tests/browser/test_session_documents.py and
// the open_mesh/goto helpers of test_view_compat.py): the agents that open documents, the layout
// helpers, the document frame of a pane.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type {Frame, Page} from 'playwright-core';
import {type Batch0Mesh, goto, writeDoc} from './batch0-harness.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
// app.js script-scope bindings, used inside page functions.
declare const panes: any[];
declare const refresh: () => Promise<void>;
declare const openWeb: (target: string, a?: unknown, options?: unknown) => void;

export const PANE_FRAME = 'iframe.web:not([hidden])';

/** Creates mesh sessions and speaks for them: what `mesh-open [flags] doc` sends from a session. */
export class Agents {
  readonly tokens = new Map<string, string>();
  readonly mesh: Batch0Mesh;
  readonly homeDir: string;
  constructor(mesh: Batch0Mesh, homeDir: string) { this.mesh = mesh; this.homeDir = homeDir; }

  async start(name: string): Promise<void> {
    await this.mesh.start_shell(name, this.homeDir);
    this.tokens.set(name, await this.mesh.sessionToken(name));
  }

  /** `name` = null speaks with the master token. */
  async open(name: string | null, doc: string, flags: Record<string, unknown> = {}): Promise<void> {
    const auth = name === null ? {master: true as const} : {session: this.tokens.get(name)!};
    await this.mesh.ok('POST', '/api/open', {target: String(doc), ...flags}, auth);
  }
}

export async function openMesh(page: Page, mesh: Batch0Mesh): Promise<void> {
  await mesh.signInContext(page.context());
  await goto(page, `${mesh.base}/`);
  await page.waitForFunction(() => typeof openWeb === 'function' && panes.length > 0);
}

/** The mesh with exactly these panes ("" = an empty pane). */
export async function showLayout(page: Page, mesh: Batch0Mesh, ids: string[]): Promise<void> {
  await mesh.signInContext(page.context());
  await goto(page, `${mesh.base}/#${ids.join(',')}`);
  await waitLayout(page, ids);
}

export const layoutOf = (page: Page): Promise<string[]> => page.evaluate(() => panes.map(pane => pane.id || ''));

export async function waitLayout(page: Page, ids: string[]): Promise<void> {
  await page.waitForFunction(expected => JSON.stringify(panes.map(pane => pane.id || '')) === expected,
    JSON.stringify(ids), {timeout: 10000});
}

export const refreshPage = (page: Page): Promise<void> => page.evaluate(() => refresh());

export function pageDoc(homeDir: string, name = 'd', text = 'v1'): string {
  return writeDoc(homeDir, `p4b/${name}.html`, `<!doctype html><p id='t'>${text}</p>`);
}

export const webId = (doc: string): string => `web:${doc}`;

/** Open one document in the Mesh without needing a terminal session. */
export async function showDocument(page: Page, mesh: Batch0Mesh, doc: string) {
  await openMesh(page, mesh);
  await page.evaluate(target => openWeb(target), String(doc));
  const frame = page.frameLocator(PANE_FRAME);
  await frame.locator('body').waitFor();
  return frame;
}

/** Dispatch the local-document click that the history bridge observes (see the Python original). */
export async function clickLocalHtmlLink(page: Page, selector: string): Promise<void> {
  await page.frameLocator(PANE_FRAME).locator(selector).evaluate(link =>
    link.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, button: 0})));
}

/** The shown pane's frame once it holds its /view/ document. */
export async function viewFrame(page: Page, timeoutMs = 5000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const handle = await page.locator(PANE_FRAME).elementHandle();
    const frame = await handle!.contentFrame();
    if (frame !== null && frame.url().includes('/view/')) return frame;
    assert.ok(Date.now() < deadline, `no /view/ document in ${PANE_FRAME}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

export function rewrite(doc: string, text: string, seconds: number): void {
  fs.writeFileSync(doc, `<!doctype html><p id='t'>${text}</p>`);
  fs.utimesSync(doc, seconds, seconds);
}

