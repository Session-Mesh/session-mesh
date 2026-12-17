// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Browser coverage for the browser-local tab-group workspace. Replaces tests/browser/test_workspace.py.
// Needs a Chromium: MESH_CHROMIUM=<path> (skipped without it; MESH_REQUIRE_BROWSER=1 makes the
// absence a failure) and the native PTY host of MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import type {Browser, Page} from 'playwright-core';
import {Desk, skip, launch, ui} from './browser-fixtures/batch3-desk.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any, data: any, panes: any, workspaceGroups: any;
declare function find(id: string): any;
declare function refresh(): unknown;
declare function openWeb(path: string): unknown;
declare function openBoard(id: string): unknown;
declare function openContextualDiff(cwd: string): unknown;
declare function setActive(pane: unknown): unknown;
declare function addPane(id: string): unknown;

const DOCUMENT = ui('paneActions.identity.kind.document');
const BOARD = ui('paneActions.identity.kind.board');
const UNKNOWN_SESSION = ui('paneActions.identity.session', {session: ui('paneActions.identity.sessionUnknown')});

let browser: Browser;
let desk: Desk;
let home: string;
let shots: string;
before(async () => { if (!skip) browser = await launch(); });
after(async () => { await browser?.close(); });
beforeEach(async () => {
  if (skip) return;
  desk = await Desk.start(browser);
  home = desk.dir();
  shots = fs.mkdtempSync(path.join(desk.mesh.scratch, 'shots-'));
});
afterEach(async () => { await desk?.stop(); });

/** The `workspace` fixture: a signed-in 1000x700 page with the session `workspace` open. */
async function workspace(): Promise<Page> {
  await desk.newShell('workspace', home);
  const tab = await desk.open({viewport: {width: 1000, height: 700}});
  await tab.click('#list .item[data-id="workspace"]');
  await tab.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1);
  return tab;
}

const bodyText = (pane: ReturnType<Page['locator']>) => pane.locator('.p-provenance-body').innerText();
const savedWorkspace = (tab: Page, key: string) => tab.evaluate(k => JSON.parse(localStorage.getItem(k)!), key);

describe('the tab-group workspace', {skip}, () => {
  test('terminal info copies the mesh name and the envelope opens the mailbox', async () => {
    const tab = await workspace();
    // The envelope belongs to application-launched agent sessions, so this shell is shown as one.
    await tab.evaluate(() => { find(active.id).known_agent = 'codex'; active.header(); });
    const identity = await tab.evaluate(() => { const s = find(active.id); return {id: s.name, created: s.created, agent: 'codex'}; });
    await tab.route('**/api/agent-mail/messages**', async route => {
      const peer = {id: 'other-session', created: 2, agent: 'claude'};
      const message = {id: 'a'.repeat(32), conversation_id: 'b'.repeat(32), source: peer, target: identity,
        kind: 'message', text: '<b>hello</b>', created: 3, seq: 1};
      await route.fulfill({json: {identity, received: [message], sent: [], truncated: false,
        requests: [], always: [{id: 'c'.repeat(32), source: peer, target: identity, created: 4}]}});
    });
    await tab.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable: true,
      value: {writeText: async (text: string) => { (window as any).copiedMeshName = text; }}}));
    const pane = tab.locator('.pane').filter({has: tab.locator('.p-name', {hasText: 'workspace'})});
    await pane.getByLabel(ui('pane.identity'), {exact: true}).click();
    const body = pane.locator('.p-provenance-body');
    assert.ok((await body.innerText()).includes(ui('pane.meshSessionName', {name: identity.id})));
    await body.getByRole('button', {name: ui('pane.copySessionNameLabel')}).click();
    assert.equal(await tab.evaluate(() => (window as any).copiedMeshName), identity.id);
    assert.ok(!(await body.innerText()).includes(ui('mailbox.title')), 'the mailbox is no longer a second display in Info');
    await pane.getByRole('button', {name: ui('pane.mailboxAria')}).click();
    const dialog = tab.locator('#dlg-mailbox');
    await dialog.locator('.mailbox-message').waitFor();
    assert.equal(await dialog.locator('.mailbox-text').textContent(), '<b>hello</b>');
    assert.ok((await dialog.innerText()).includes(ui('mailbox.policyIn', {peer: 'other-session', agent: 'claude'})));
  });

  test('a contextual phone reload restores the terminal, not the snapshot', async () => {
    const tab = await workspace();
    await tab.setViewportSize({width: 390, height: 900});
    // The Python original replaced the worktree observer in-process so that the listing issued a diff
    // selector. Here the server is a separate process without that observer: the listing is given an
    // opaque selector for each directory (the diff route is stubbed below, so it is never validated).
    await tab.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      const body = await response.json();
      for (const row of body.portfolio?.mesh_sessions?.directories ?? []) row.diff_selector ??= 'selector.mac';
      await route.fulfill({response, json: body});
    });
    await tab.evaluate(() => refresh());
    await tab.route('**/api/portfolio/diff/**', async route => {
      await route.fulfill({json: {state: 'observed', files: ['secret-content.txt'], unified: '+snapshot-only'}});
    });
    await tab.evaluate(() => openContextualDiff(data.portfolio.mesh_sessions.directories[0].cwd));
    await tab.waitForFunction(() => (document.querySelector('.contextual-diff-panel') as HTMLElement | null)?.innerText.includes('snapshot-only'));
    const saved = await tab.evaluate(() => localStorage.getItem('mesh.workspace.v1'))!;
    assert.ok(saved!.includes('"id":"workspace"'));
    assert.ok(!saved!.includes('context-diff:') && !saved!.includes('snapshot-only'));
    await tab.reload({waitUntil: 'domcontentloaded'});
    await tab.waitForFunction(() => active?.conn?.name === 'workspace');
    assert.equal(await tab.locator('.contextual-diff-panel').count(), 0);
    assert.ok(await tab.evaluate(() => data.mesh.some((s: any) => s.name === 'workspace')));
  });

  test('panel identity does not infer a document session or rights', async () => {
    const tab = await workspace();
    const document = path.join(home, 'identity.md');
    fs.writeFileSync(document, '# Identity\n', 'utf8');
    await tab.evaluate(p => openWeb(p), document);
    await tab.waitForFunction(kind => panes.some((p: any) => p.panelIdentity?.kind === kind), DOCUMENT);
    const pane = tab.locator('.pane').filter({has: tab.locator('.p-name', {hasText: 'identity.md'})});
    const disclosure = pane.getByLabel(ui('pane.identity'), {exact: true});
    await disclosure.click();
    const body = pane.locator('.p-provenance-body');
    await tab.waitForFunction(([kind, state]) => panes.some((p: any) => p.panelIdentity?.kind === kind && p.panelIdentity.state === state),
      [DOCUMENT, ui('paneActions.identity.state.frameLoaded')]);
    const text = await body.innerText();
    assert.ok(text.includes(UNKNOWN_SESSION));
    assert.ok(text.includes(ui('paneActions.identity.rightsHidden')));
    assert.ok(text.includes(ui('paneActions.identity.origin', {origin: ui('paneActions.identity.originLocal')})));
    await tab.keyboard.press('Escape');
    assert.ok(await disclosure.evaluate(el => document.activeElement === el));
    assert.ok(!await pane.locator('.p-provenance').evaluate(el => (el as HTMLDetailsElement).open));
    await tab.setViewportSize({width: 390, height: 800});
    await disclosure.click();
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await tab.locator('.bar').evaluate(el => el.getBoundingClientRect().height), 0);
    await tab.screenshot({path: path.join(shots, 'identity-phone.png')});
    // A second real inventory session must not become document provenance.
    await tab.setViewportSize({width: 1360, height: 900});
    await desk.newShell('identity-other', home);
    await tab.waitForFunction(() => data.mesh.some((s: any) => s.name === 'identity-other'));
    await tab.evaluate(() => openBoard(data.mesh.find((s: any) => s.name === 'identity-other').id));
    await tab.waitForFunction(kind => panes.some((p: any) => p.panelIdentity?.kind === kind), BOARD);
    const result = await tab.evaluate(kind => {
      const board = panes.find((p: any) => p.panelIdentity?.kind === kind);
      // Adversarial display fixture only; API session names are stricter.
      find(find(board.id).session).name = '<script>other</script>';
      setActive(panes.find((p: any) => p.id === 'workspace'));
      board.header();
      const linked = board.panelIdentity.session;
      const safe = !board.el.querySelector('.p-provenance-body script');
      data.mesh = data.mesh.filter((s: any) => s.id !== find(board.id).session);
      board.header();
      return {linked, safe, state: board.panelIdentity.state, session: board.panelIdentity.session};
    }, ui('paneActions.identity.kind.board'));
    assert.deepEqual(result, {linked: ui('paneActions.identity.session', {session: '<script>other</script>'}), safe: true,
      state: ui('paneActions.identity.state.unavailable'), session: UNKNOWN_SESSION});
    await tab.screenshot({path: path.join(shots, 'identity-desktop.png')});
    await tab.evaluate(p => openWeb(p), document);
    await tab.waitForFunction(kind => panes.some((p: any) => p.panelIdentity?.kind === kind), DOCUMENT);
    await tab.reload({waitUntil: 'domcontentloaded'});
    await tab.waitForFunction(kind => panes.some((p: any) => p.panelIdentity?.kind === kind), DOCUMENT);
    assert.equal(await tab.evaluate(kind => panes.find((p: any) => p.panelIdentity?.kind === kind).panelIdentity.session, DOCUMENT), UNKNOWN_SESSION);
  });

  test('direct phone panels preserve the document, the terminal and the focus', async () => {
    const tab = await workspace();
    const terminal = await tab.evaluateHandle(() => active);
    const document = path.join(home, 'panels.md');
    fs.writeFileSync(document, '# Panel document\n', 'utf8');
    await tab.setViewportSize({width: 390, height: 800});
    const requests: string[] = [];
    tab.on('request', request => requests.push(request.url()));
    const button = tab.getByRole('button', {name: ui('mobile.panelsAria'), exact: true});
    assert.ok(await button.isVisible());
    const box = (await button.boundingBox())!;
    assert.ok(box.width >= 44 && box.height >= 44);
    // Existing mobile document opening reuses the foreground pane; create the
    // adjacent document at desktop width before exercising the phone selector.
    await tab.setViewportSize({width: 1000, height: 700});
    await tab.evaluate(p => openWeb(p), document);
    await tab.waitForFunction(original => panes.length === 2 && panes.includes(original)
      && panes.some((p: any) => p.id.startsWith('web:')), terminal);
    await tab.setViewportSize({width: 390, height: 800});
    await button.click();
    await tab.getByRole('button', {name: `${ui('pane.kind.terminal')} · workspace`, exact: true}).click();
    await tab.waitForFunction(() => active?.id === 'workspace');
    await button.click();
    await tab.keyboard.press('Escape');
    assert.equal(await button.getAttribute('aria-expanded'), 'false');
    assert.ok(await button.evaluate(el => document.activeElement === el));
    await button.click();
    await tab.getByRole('button', {name: `${ui('pane.kind.document')} · panels.md`, exact: true}).click();
    await tab.waitForFunction(() => active?.id?.startsWith('web:'));
    await button.click();
    await tab.getByRole('button', {name: ui('mobilePanels.closeLabel', {name: 'panels.md'}), exact: true}).click();
    // Closing a panel must restore the original terminal before the sheet
    // is dismissed. Escape must leave that same terminal selected.
    assert.deepEqual(await tab.evaluate(original => ({
      count: panes.length, retained: panes.includes(original), selected: active === original,
    }), terminal), {count: 1, retained: true, selected: true});
    await tab.keyboard.press('Escape');
    assert.equal(await button.getAttribute('aria-expanded'), 'false');
    assert.ok(await tab.evaluate(original => active === original && active.id === 'workspace', terminal));
    await terminal.dispose();
    assert.ok(!requests.some(url => url.includes('/api/kill') || url.includes('/api/stop')));
    await tab.reload({waitUntil: 'domcontentloaded'});
    await tab.waitForFunction(() => active?.id === 'workspace');
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await tab.locator('.bar').evaluate(el => el.getBoundingClientRect().height), 0);
    await tab.screenshot({path: path.join(shots, 'phone.png')});
    await tab.setViewportSize({width: 1360, height: 900});
    assert.ok(!await button.isVisible());
    await tab.screenshot({path: path.join(shots, 'desktop.png')});
  });

  test('tabs are local, typed and preserve the live terminal instance', async () => {
    const tab = await workspace();
    assert.equal(await tab.locator('.workspace-tab').count(), 1);
    assert.equal(await tab.evaluate(() => { active.term.__workspace_probe = 'kept'; return active.group.tabs.length; }), 1);

    await tab.getByRole('button', {name: ui('pane.addTab')}).click();
    assert.equal(await tab.locator('.workspace-tab').count(), 2);
    const saved = await savedWorkspace(tab, 'mesh.workspace.v1');
    assert.equal(saved.columns[0].tabs[0].kind, 'terminal');

    await tab.locator('.workspace-tab').nth(0).click();
    await tab.waitForFunction(() => active?.id === 'workspace');
    assert.equal(await tab.evaluate(() => active.term.__workspace_probe), 'kept');
    assert.equal(await tab.evaluate(() => localTerminalSockets.get(active.conn?.terminal)?.readyState), 1);
    assert.equal((await savedWorkspace(tab, 'mesh.workspace.v1')).columns[0].active, 0);

    await tab.reload({waitUntil: 'domcontentloaded'});
    await tab.waitForFunction(() => document.querySelectorAll('.workspace-tab').length === 2);
    assert.ok(await tab.evaluate(() => workspaceGroups[0].selected === workspaceGroups[0].tabs[0]));
  });

  test('workspace v1 migrates to an inert v2 slot without relaunching', async () => {
    const tab = await workspace();
    const requests: string[] = [];
    tab.on('request', request => requests.push(request.url()));
    await tab.evaluate(() => {
      localStorage.removeItem('mesh.workspace.v2');
      localStorage.setItem('mesh.workspace.v1', JSON.stringify({
        active: 'workspace', columns: [{grow: 1, active: 1, tabs: [
          {id: 'gone-session', kind: 'terminal'}, {id: 'workspace', kind: 'terminal'},
        ]}],
      }));
    });
    await tab.reload({waitUntil: 'domcontentloaded'});
    await tab.waitForFunction(() => workspaceGroups[0]?.tabs.length === 2 && active?.id === 'workspace');
    const saved = await savedWorkspace(tab, 'mesh.workspace.v2');
    assert.equal(saved.version, 2);
    assert.deepEqual(saved.active, {column: 0, tab: 1});
    assert.deepEqual(saved.columns[0].tabs[0], {type: 'terminal', target: 'gone-session'});
    await tab.locator('.workspace-tab').nth(0).click();
    assert.ok((await tab.locator('.empty:visible').innerText()).includes(ui('pane.unavailable.gone')));
    assert.ok(!requests.some(url => url.includes('/api/new') || url.includes('/api/restore')));
    await tab.setViewportSize({width: 390, height: 800});
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });

  test('columns can be reordered without an API or terminal action', async () => {
    const tab = await workspace();
    await tab.locator('#btn-split').click();
    await tab.waitForFunction(() => document.querySelectorAll('.workspace-group').length === 2);
    const before: string[] = await tab.evaluate(() => workspaceGroups.map((g: any) => g.id));
    await tab.locator('.workspace-group').nth(0).getByRole('button', {name: ui('pane.moveRight')}).click();
    assert.deepEqual(await tab.evaluate(() => workspaceGroups.map((g: any) => g.id)), [before[1], before[0]]);
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });

  test('tabs have standard keyboard semantics', async () => {
    const tab = await workspace();
    await tab.getByRole('button', {name: ui('pane.addTab')}).click();
    const first = tab.locator('.workspace-tab').nth(0), second = tab.locator('.workspace-tab').nth(1);
    await first.focus();
    await tab.keyboard.press('ArrowRight');
    assert.equal(await second.getAttribute('aria-selected'), 'true');
    assert.ok(await tab.evaluate(() => document.activeElement === document.querySelectorAll('.workspace-tab')[1]));
    await tab.keyboard.press('Home');
    assert.equal(await first.getAttribute('aria-selected'), 'true');
  });

  test('phone panels can switch and close without killing a session', async () => {
    await desk.newShell('mobile-a', home);
    await desk.newShell('mobile-b', home);
    const tab = await desk.open({viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true});
    await tab.getByRole('button', {name: ui('bar.sessions'), exact: true}).click();
    await tab.click('#list .item[data-id="mobile-a"]');
    await tab.waitForFunction(() => active?.id === 'mobile-a');
    await tab.evaluate(() => addPane('mobile-b'));
    await tab.waitForFunction(() => workspaceGroups.length === 2);
    await tab.getByRole('button', {name: ui('bar.sessions'), exact: true}).click();
    await tab.click('#list .item[data-id="mobile-a"]');
    await tab.waitForFunction(() => active?.id === 'mobile-a');
    assert.equal((await savedWorkspace(tab, 'mesh.workspace.v1')).active, 'mobile-a');
    assert.equal((await savedWorkspace(tab, 'mesh.workspace.v1')).columns.length, 2);
    await tab.reload({waitUntil: 'domcontentloaded'});
    await tab.waitForFunction(() => active?.id === 'mobile-a' && workspaceGroups.length === 2);
    await tab.getByRole('button', {name: ui('mobile.panelsAria')}).click();
    await tab.getByRole('button', {name: `${ui('pane.kind.terminal')} · mobile-a`}).click();
    await tab.waitForFunction(() => active?.id === 'mobile-a');
    assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await tab.getByRole('button', {name: ui('mobile.panelsAria')}).click();
    await tab.getByRole('button', {name: ui('mobilePanels.closeLabel', {name: 'mobile-a'})}).click();
    await tab.waitForFunction(() => active?.id === 'mobile-b');
    assert.ok(await tab.evaluate(() => !panes.some((p: any) => p.id === 'mobile-a')));
    assert.ok(await tab.evaluate(() => data.mesh.some((s: any) => s.id === 'mobile-a')));
    assert.equal((await savedWorkspace(tab, 'mesh.workspace.v1')).active, 'mobile-b');
  });
});
