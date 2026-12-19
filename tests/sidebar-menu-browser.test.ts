// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The sidebar in a real browser: dragging near an edge scrolls the list, and a session has a context
// menu (right click, long press, menu key). Replaces tests/browser/test_sidebar_menu.py.
// Needs a Chromium: MESH_CHROMIUM=<path> (skipped without it; MESH_REQUIRE_BROWSER=1 makes the
// absence a failure) and the native PTY host of MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import {after, afterEach, before, describe, test} from 'node:test';
import type {Browser, Page} from 'playwright-core';
import {Desk, PHONE, Scripted, launch, skip, ui} from './browser-fixtures/batch3-desk.ts';

// app.js script-scope bindings, read inside page functions (the page's policy refuses eval).
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const data: any, panes: any, folded: any, paneTargets: any, active: any;
declare const $: (selector: string) => any;
declare function refresh(): unknown;
declare function closeSession(name: string): unknown;
declare function find(id: string): any;

let browser: Browser;
let desk: Desk | undefined;
before(async () => { if (!skip) browser = await launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await desk?.stop(); desk = undefined; });

/** make(names, ...): a mesh showing these new sessions, and its page. */
async function make(names: string[], viewport = {width: 1000, height: 520}, options: Record<string, unknown> = {}):
    Promise<{tab: Page; scripted: Scripted; desk: Desk}> {
  desk = await Desk.start(browser);
  const home = desk.dir();
  for (const name of names) await desk.newShell(name, home);
  const tab = await desk.open({viewport, ...options});
  const scripted = new Scripted(tab);
  await tab.waitForFunction(count => data?.mesh?.length >= count, names.length, {timeout: 10000});
  return {tab, scripted, desk};
}

const item = (name: string) => `#list .item[data-id="${name}"]`;
// The row in the mesh list itself (a session that needs me is also shown, undraggable, up top).
const loose = (name: string) => `#list .loose .item[data-id="${name}"]`;
const folderHead = (name: string) => `#list [data-folder-head="${name}"]`;
const folderRename = (name: string) => `#list [data-folder-rename="${name}"]`;
const sessionOf = (tab: Page, name: string) => tab.evaluate(n => data.mesh.find((s: any) => s.name === n), name);
const visibleOrder = (tab: Page): Promise<string[]> =>
  tab.evaluate(() => [...document.querySelectorAll<HTMLElement>('#list .loose .item')].map(e => e.dataset.id!));

const MENU = '.ctx-menu';
const entry = (label: string) => `${MENU} [role=menuitem]:has-text("${label}")`;
const menuLabels = (tab: Page): Promise<string[]> =>
  tab.$$eval(`${MENU} [role=menuitem]`, nodes => nodes.map(node => node.textContent!.trim()));

// ------------------------------------------------------------ drag autoscroll

/** Poll in the page (Playwright's own waiting does not return while a drag is held). */
async function until(tab: Page, predicate: (arg: number) => boolean, arg: number, seconds = 8): Promise<void> {
  for (let i = 0; i < seconds / 0.05; i++) {
    if (await tab.evaluate(predicate, arg)) return;
    await tab.waitForTimeout(50);
  }
  assert.fail(`still false after ${seconds}s: ${predicate}`);
}

async function startDrag(tab: Page, name: string) {
  const row = tab.locator(loose(name));
  await row.scrollIntoViewIfNeeded();
  const box = (await row.boundingBox())!;
  await tab.mouse.move(box.x + 30, box.y + 15);
  await tab.mouse.down();
  await tab.mouse.move(box.x + 40, box.y + 60, {steps: 4});
  return box;
}

/** Keep dragging toward the row, reversing at the edge if scrolling passed it. */
async function dragToVisibleRow(tab: Page, name: string, x: number): Promise<void> {
  for (let attempt = 0; attempt < 160; attempt++) {
    const pos = await tab.evaluate(selector => {
      const list = $('#list').getBoundingClientRect(), row = $(selector).getBoundingClientRect();
      return {top: list.top, bottom: list.bottom, rowTop: row.top};
    }, loose(name));
    const zone = Math.min(56, (pos.bottom - pos.top) / 3);
    const dropY = pos.rowTop + 8;
    if (pos.top + zone + 4 < dropY && dropY < pos.bottom - zone - 4) {
      const dropX = x + attempt % 2;
      await tab.mouse.move(dropX, dropY);
      const landed = await tab.evaluate(([selector, px, py]) => {
        const row = $(selector as string);
        return row?.classList.contains('drop-before') && document.elementFromPoint(px as number, py as number)?.closest('.item') === row;
      }, [loose(name), dropX, dropY]);
      if (landed) return;
      await tab.waitForTimeout(50);
      continue;   // The list may still be moving; measure the row again.
    }
    const edge = dropY <= pos.top + zone + 4 ? pos.top + 2 : pos.bottom - 2;
    await tab.mouse.move(x, edge);
    await tab.waitForTimeout(50);
  }
  assert.fail(`drag target did not come into view: ${name}`);
}

describe('the sidebar', {skip}, () => {
  for (const [observationDelay, id] of [[0, 'prompt'], [2200, 'late-observation']] as const) {
    test(`dragging near the bottom edge scrolls the list and the drop lands there (${id})`, async () => {
      const {tab} = await make(Array.from({length: 10}, (_, i) => `drag-bottom-${String(i).padStart(2, '0')}`));
      await tab.fill('#filter', 'drag-bottom-');
      assert.equal((await visibleOrder(tab)).length, 10);
      assert.ok(await tab.evaluate(() => $('#list').scrollHeight > $('#list').clientHeight + 100));
      const order = await visibleOrder(tab);
      const first = order[0]!, last = order.at(-1)!;
      assert.notEqual(first, last);
      assert.equal(await tab.evaluate(() => $('#list').scrollTop), 0);
      const box = await startDrag(tab, first);
      const start = await tab.evaluate(() => $('#list').scrollTop);
      await tab.mouse.move(box.x + 40, await tab.evaluate(() => innerHeight) - 8, {steps: 4});   // bottom edge
      if (observationDelay) await tab.waitForTimeout(observationDelay);   // The dragged list can move while the observer is late.
      await until(tab, (limit: number) => $('#list').scrollTop > limit, start + 60);
      await tab.mouse.move(box.x + 40, box.y + 100);   // off the edge: it stops
      await dragToVisibleRow(tab, last, box.x + 40);
      const focusedId = await tab.evaluate(() => (document.activeElement?.closest('#list .item') as HTMLElement | null)?.dataset.id ?? null);
      await tab.mouse.up();
      await tab.waitForFunction(id0 => data.mesh.map((s: any) => s.id).indexOf(id0) === data.mesh.length - 2, first);
      assert.deepEqual((await visibleOrder(tab)).slice(-2), [first, last]);
      assert.deepEqual(await visibleOrder(tab), await tab.evaluate(() => data.mesh.map((s: any) => s.id)));
      if (focusedId)
        assert.equal(await tab.evaluate(() => (document.activeElement?.closest('#list .item') as HTMLElement | null)?.dataset.id), focusedId);
    });
  }

  test('dragging near the top edge scrolls back up', async () => {
    const {tab} = await make(Array.from({length: 10}, (_, i) => `drag-top-${String(i).padStart(2, '0')}`));
    await tab.fill('#filter', 'drag-top-');
    assert.equal((await visibleOrder(tab)).length, 10);
    const last = (await visibleOrder(tab)).at(-1)!;
    await tab.evaluate(selector => $(selector).scrollIntoView({block: 'center'}), loose(last));
    const start = await tab.evaluate(() => $('#list').scrollTop);
    assert.ok(start > 200, String(start));
    const box = await startDrag(tab, last);
    const top = await tab.evaluate(() => $('#list').getBoundingClientRect().top);
    await tab.mouse.move(box.x + 40, top - 12, {steps: 4});   // over the filter, past the list
    await until(tab, (limit: number) => $('#list').scrollTop < limit, start - 200);
    await tab.mouse.up();
  });

  test('the list stops scrolling after the drop', async () => {
    const {tab} = await make(Array.from({length: 10}, (_, i) => `drag-stop-${String(i).padStart(2, '0')}`));
    await tab.fill('#filter', 'drag-stop-');
    assert.equal((await visibleOrder(tab)).length, 10);
    const box = await startDrag(tab, (await visibleOrder(tab))[0]!);
    const start = await tab.evaluate(() => $('#list').scrollTop);
    await tab.mouse.move(box.x + 40, await tab.evaluate(() => innerHeight) - 8, {steps: 4});
    await until(tab, (limit: number) => $('#list').scrollTop > limit, start + 20);
    await tab.mouse.up();
    await tab.waitForTimeout(200);
    const rest = await tab.evaluate(() => $('#list').scrollTop);
    await tab.waitForTimeout(400);
    assert.equal(await tab.evaluate(() => $('#list').scrollTop), rest);
  });

  // ------------------------------------------------------------ the menu

  async function rightClick(tab: Page, name: string): Promise<void> {
    await tab.click(item(name), {button: 'right'});
    await tab.waitForSelector(MENU);
  }

  test('the menu of a mesh session lists its actions', async () => {
    const {tab} = await make(['ma']);
    await rightClick(tab, 'ma');
    assert.deepEqual(await menuLabels(tab), [ui('menu.rename'), ui('menu.moveTo'), ui('workspaces.sessionProjects'), ui('menu.openInColumn'),
      ui('menu.redraw'), ui('menu.resetModes'), ui('menu.closeSession')]);
  });

  test('Restart confirms the observed conversation and shows the server’s refusal', async () => {
    const name = 'restart-agent';
    const {tab, scripted} = await make([name]);
    await tab.waitForSelector(`${loose(name)}[draggable]`);
    const snapshot = await tab.evaluate(() => structuredClone(data));
    const row = snapshot.mesh[0];
    const pid = 4242;
    const conversation = '12345678-1234-1234-1234-123456789abc';
    const restart = tab.getByRole('menuitem', {name: 'Restart', exact: true});
    row.known_agent = 'codex';
    row.restart_capable = true;
    row.agent = {type: 'codex', pid, argv: ['codex'], foreground: true,
      session_id: conversation, identity_source: 'history_cwd', status: 'idle'};
    await tab.route('**/api/sessions*', route => route.fulfill({json: snapshot}));
    const submissions: unknown[] = [];
    await tab.route('**/api/session-actions/operator/restart', route => {
      submissions.push(route.request().postDataJSON());
      return route.fulfill({status: 409, body: 'The session changed; nothing was stopped'});
    });

    await tab.evaluate(() => refresh());
    await tab.waitForFunction(id => find(id)?.agent?.identity_source === 'history_cwd', name);
    await rightClick(tab, name);
    assert.equal(await restart.count(), 0, 'a guessed conversation is ineligible');
    await tab.keyboard.press('Escape');

    row.agent.identity_source = 'hook';
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(id => find(id)?.agent?.identity_source === 'hook', name);
    scripted.accept = false;
    await rightClick(tab, name);
    await restart.click();
    assert.deepEqual(scripted.dialogs.at(-1), ['confirm', ui('restart.confirm', {name})]);
    assert.deepEqual(submissions, []);

    scripted.accept = true;
    await rightClick(tab, name);
    await restart.click();
    await tab.locator('#flash').filter({hasText: 'The session changed. Nothing was stopped.'}).waitFor();
    assert.deepEqual(submissions, [{id: name, created: row.created, conversation, pid}]);

    await tab.unroute('**/api/session-actions/operator/restart');
    await tab.route('**/api/session-actions/operator/restart', route => route.fulfill({json: {
      state: 'failed', result: {error: 'The resumed agent could not be verified. Check the terminal. If the agent has exited, close the empty terminal and recover the conversation from History.'},
    }}));
    await rightClick(tab, name);
    await restart.click();
    const recovery = tab.locator('#flash').filter({hasText: ui('server.restartUnconfirmed')});
    await recovery.waitFor();
    await tab.waitForTimeout(2000);
    assert.ok(await recovery.isVisible(), 'the recovery instructions stay visible long enough to read');
  });

  for (const key of ['Enter', 'Escape']) {
    test(`rename from the menu (${key})`, async () => {
      const {tab} = await make(['mb']);
      await rightClick(tab, 'mb');
      await tab.click(entry(ui('menu.rename')));
      await tab.waitForSelector('#list input.rename');
      await tab.fill('#list input.rename', 'Joli nom');
      await tab.press('#list input.rename', key);
      if (key === 'Enter') await tab.waitForFunction(() => data.mesh.some((s: any) => s.name === 'mb' && s.label === 'Joli nom'));
      await tab.waitForFunction(() => !document.querySelector('#list input.rename'), undefined, {timeout: 1500});
      assert.ok(!await tab.evaluate(() => document.activeElement?.matches('input.rename')));
      await tab.evaluate(() => refresh());
      const row = await sessionOf(tab, 'mb');
      assert.equal(row.label ?? null, key === 'Enter' ? 'Joli nom' : null);
      assert.equal(await tab.innerText(`${item(row.id)} .name`), key === 'Enter' ? 'Joli nom' : 'mb');
      assert.equal(await tab.$(MENU), null);
    });
  }

  test('move to an existing folder', async () => {
    const {tab, desk} = await make(['mc', 'md']);
    await desk.api('/api/organize', {op: 'folder-add', name: 'Projets'});
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(() => data.folders?.includes('Projets'));
    await rightClick(tab, 'mc');
    await tab.click(entry(ui('menu.moveTo')));
    await tab.click(entry('Projets'));
    await tab.waitForFunction(() => data.mesh.some((s: any) => s.name === 'mc' && s.folder === 'Projets'));
    assert.ok(!(await sessionOf(tab, 'md')).folder);
    assert.equal(await tab.$(MENU), null);
  });

  test('move out of its folder', async () => {
    const {tab, desk} = await make(['me']);
    await desk.api('/api/organize', {op: 'folder-add', name: 'Vrac'});
    await desk.api('/api/organize', {op: 'move', id: 'me', folder: 'Vrac', before: null});
    await tab.evaluate(() => refresh());
    await tab.waitForFunction(() => data.mesh[0].folder === 'Vrac');
    await rightClick(tab, 'me');
    await tab.click(entry(ui('menu.moveTo')));
    await tab.click(entry(ui('folders.none')));
    await tab.waitForFunction(() => !data.mesh[0].folder);
  });

  test('move to a new folder creates it first', async () => {
    const {tab, scripted} = await make(['mf']);
    scripted.reply = 'Neuf';
    await rightClick(tab, 'mf');
    await tab.click(entry(ui('menu.moveTo')));
    await tab.click(entry(ui('folders.newEntry')));
    await tab.waitForFunction(() => data.folders.includes('Neuf') && data.mesh[0].folder === 'Neuf');
    assert.equal(scripted.dialogs[0]![0], 'prompt');
  });

  test('a cancelled new folder changes nothing', async () => {
    const {tab, scripted} = await make(['mg']);
    scripted.accept = false;
    const folders = await tab.evaluate(() => data.folders || []);
    await rightClick(tab, 'mg');
    await tab.click(entry(ui('menu.moveTo')));
    await tab.click(entry(ui('folders.newEntry')));
    assert.deepEqual(await tab.evaluate(() => data.folders || []), folders);
    assert.ok(!(await sessionOf(tab, 'mg')).folder);
  });

  // ------------------------------------------------------------ folder rename

  test('folder rename action keeps the fold across a page refresh', async () => {
    const {tab, desk} = await make(['fr']);
    await desk.api('/api/organize', {op: 'folder-add', name: 'Avant'});
    await desk.api('/api/organize', {op: 'move', id: 'fr', folder: 'Avant', before: null});
    await tab.evaluate(() => refresh());
    await tab.waitForSelector(folderHead('Avant'));

    await tab.click(folderHead('Avant'));
    assert.ok(await tab.evaluate(() => folded.has('dir:Avant')));
    await tab.click(folderRename('Avant'));
    await tab.waitForSelector('#list input.rename');
    assert.equal(await tab.$(`${folderHead('Avant')} input.rename`), null);
    assert.ok(await tab.$('#list .folder-toolbar > input.folder-rename-input'));
    await tab.fill('#list input.rename', 'Après   plié');
    await tab.press('#list input.rename', 'Enter');
    await tab.waitForFunction(() => data.folders?.includes('Après plié'));
    assert.ok(await tab.evaluate(() => folded.has('dir:Après plié') && !folded.has('dir:Avant')));

    await tab.reload();
    await tab.waitForSelector(folderHead('Après plié'));
    assert.ok(await tab.evaluate(() => folded.has('dir:Après plié')));
    assert.ok((await tab.getAttribute(folderHead('Après plié'), 'class'))!.includes('folded'));
  });

  test('folder rename action can be cancelled without changing the folder', async () => {
    const {tab, desk} = await make(['fc']);
    await desk.api('/api/organize', {op: 'folder-add', name: 'Avant'});
    await tab.evaluate(() => refresh());
    await tab.waitForSelector(folderRename('Avant'));

    await tab.focus(folderRename('Avant'));
    await tab.keyboard.press('Enter');
    await tab.fill('#list input.rename', 'Après');
    await tab.press('#list input.rename', 'Escape');

    assert.deepEqual(await tab.evaluate(() => data.folders), ['Avant']);
    assert.ok(await tab.$(folderHead('Avant')));
    assert.equal(await tab.$(folderHead('Après')), null);
  });

  test('folder rename action refuses a duplicate without losing the original', async () => {
    const {tab, desk} = await make(['fd']);
    await desk.api('/api/organize', {op: 'folder-add', name: 'Avant'});
    await desk.api('/api/organize', {op: 'folder-add', name: 'Existe'});
    await tab.evaluate(() => refresh());
    await tab.waitForSelector(folderRename('Avant'));

    await tab.click(folderRename('Avant'));
    await tab.fill('#list input.rename', 'Existe');
    await tab.press('#list input.rename', 'Enter');
    await tab.waitForFunction(() => !$('#flash').hidden);

    assert.deepEqual(await tab.evaluate(() => data.folders), ['Avant', 'Existe']);
    assert.ok(await tab.$(folderHead('Avant')));
    assert.ok(await tab.$(folderHead('Existe')));
  });

  test('kill asks first and obeys the answer', async () => {
    const {tab, scripted} = await make(['mh', 'mi']);
    const created = await tab.evaluate(() => data.mesh.find((s: any) => s.name === 'mh').created);
    const sent: unknown[] = [];
    tab.on('request', request => { if (request.url().includes('/api/kill/mh')) sent.push(request.postDataJSON()); });
    scripted.accept = false;
    await rightClick(tab, 'mh');
    await tab.click(entry(ui('menu.closeSession')));
    assert.deepEqual(scripted.dialogs, [['confirm', ui('stop.confirmSession', {name: 'mh'})]]);
    assert.ok(await sessionOf(tab, 'mh'));
    scripted.accept = true;
    await rightClick(tab, 'mh');
    await tab.click(entry(ui('menu.closeSession')));
    await tab.waitForFunction(() => !data.mesh.some((s: any) => s.name === 'mh'), undefined, {timeout: 10000});
    assert.deepEqual(sent, [{created}]);
    assert.ok(await sessionOf(tab, 'mi'));
  });

  for (const [replacement, id] of [[false, 'stale-inventory'], [true, 'same-name-replacement']] as const) {
    test(`sidebar stop clears only the stopped pane identity (${id})`, async () => {
      const {tab} = await make(['identity-stop']);
      await tab.locator(item('identity-stop')).click();
      await tab.waitForFunction(() => active?.id === 'identity-stop');
      const snapshot = await tab.evaluate(() => structuredClone(data));
      const originalCreated = snapshot.mesh.find((s: any) => s.name === 'identity-stop').created;
      if (replacement) {
        snapshot.mesh.find((s: any) => s.name === 'identity-stop').created = originalCreated + 1;
      } else {
        snapshot.mesh = snapshot.mesh.filter((s: any) => s.name !== 'identity-stop');
        snapshot.management = {state: 'unavailable'};   // inventory retains the old identity
      }
      let accepted = false;
      await tab.route('**/api/kill/identity-stop', async route => {
        accepted = true;
        await route.fulfill({status: 200, json: {ok: true}});
      });
      await tab.route('**/api/sessions*', async route => {
        if (accepted) await route.fulfill({status: 200, json: snapshot});
        else await route.continue();
      });
      await tab.evaluate(() => closeSession('identity-stop'));
      assert.ok(accepted);
      const state = await tab.evaluate(() => ({
        paneId: active?.id ?? null, inventory: paneTargets.identity('identity-stop')?.created ?? null,
        current: find('identity-stop')?.created ?? null,
      }));
      if (replacement)
        assert.deepEqual(state, {paneId: 'identity-stop', inventory: originalCreated + 1, current: originalCreated + 1});
      else
        assert.deepEqual(state, {paneId: null, inventory: originalCreated, current: null});
    });
  }

  test('open in a new column', async () => {
    const {tab} = await make(['mj']);
    const before = await tab.evaluate(() => panes.length);
    await rightClick(tab, 'mj');
    await tab.click(entry(ui('menu.openInColumn')));
    await tab.waitForFunction(count => panes.length === count + 1 && panes.at(-1).id === 'mj', before);
  });

  test('a late sidebar scroll does not detach the menu action', async () => {
    const {tab} = await make(Array.from({length: 12}, (_, i) => `ms${i}`));
    await rightClick(tab, 'ms11');
    // Browsers may emit this after focus moved into the fixed menu.  It must
    // not turn the following click into an outside click on a detached button.
    await tab.evaluate(() => $('#list').scrollBy(0, 1));
    await tab.click(entry(ui('menu.openInColumn')));
    assert.equal(await tab.evaluate(() => panes.at(-1).id), 'ms11');
  });

  test('escape closes the menu and gives the focus back', async () => {
    const {tab} = await make(['mk']);
    await rightClick(tab, 'mk');
    await tab.keyboard.press('Escape');
    assert.equal(await tab.$(MENU), null);
    assert.equal(await tab.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.id), 'mk');
  });

  test('an outside click closes the menu and does not open anything', async () => {
    const {tab} = await make(['ml']);
    const before = await tab.evaluate(() => JSON.stringify(panes.map((p: any) => p.id)));
    await rightClick(tab, 'ml');
    await tab.mouse.click(700, 200);
    assert.equal(await tab.$(MENU), null);
    assert.equal(await tab.evaluate(() => JSON.stringify(panes.map((p: any) => p.id))), before);
  });

  test('the keyboard opens and drives the menu', async () => {
    const {tab} = await make(['mm']);
    await tab.focus(item('mm'));
    await tab.keyboard.press('Shift+F10');
    await tab.waitForSelector(MENU);
    assert.equal(await tab.evaluate(() => document.activeElement!.textContent!.trim()), ui('menu.rename'));
    await tab.keyboard.press('ArrowDown');
    assert.ok((await tab.evaluate(() => document.activeElement!.textContent!)).startsWith(ui('menu.moveTo')));
    await tab.keyboard.press('ArrowUp');
    await tab.keyboard.press('ArrowUp');   // wraps to the last entry
    assert.ok((await tab.evaluate(() => document.activeElement!.textContent!)).startsWith(ui('menu.closeSession')));
    await tab.keyboard.press('ArrowDown');
    await tab.keyboard.press('Enter');   // Rename
    await tab.waitForSelector('#list input.rename');
    assert.equal(await tab.$(MENU), null);
  });

  test('the menu key opens it too', async () => {
    const {tab} = await make(['mn']);
    await tab.focus(item('mn'));
    await tab.keyboard.press('ContextMenu');
    await tab.waitForSelector(MENU);
  });

  test('the menu stays inside the viewport', async () => {
    const {tab} = await make(['mo'], {width: 700, height: 300});
    await tab.dispatchEvent(item('mo'), 'contextmenu', {clientX: 695, clientY: 295, bubbles: true, cancelable: true});
    await tab.waitForSelector(MENU);
    const rect = await tab.$eval(MENU, e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom, innerWidth, innerHeight] as const; });
    const [left, top, right, bottom, width, height] = rect;
    assert.ok(left >= 0 && top >= 0 && right <= width && bottom <= height, String(rect));
  });

  test('an external session only offers to open it', async () => {
    const {tab} = await make(['mp']);
    const fake = {id: 'x1', kind: 'external', host: 'SSH', cwd: '/tmp', tty: '/dev/pts/9', cmd: 'claude', pid: 4242, name: 'x1'};
    // in every /api/sessions reply, not just once in `data`: the page's own refresh would
    // otherwise replace it before the right click (a race seen on slower CI runners)
    await tab.route('**/api/sessions*', async route => {
      const reply = await route.fetch();
      const body = await reply.json();
      body.external = [fake];
      await route.fulfill({response: reply, json: body});
    });
    await tab.evaluate(() => refresh());
    await tab.waitForSelector(item('x1'));
    // the list closes the menu when it scrolls (by design): on a short viewport the item sits below
    // the fold, and the click's own scroll-into-view would close the menu it just opened
    await tab.locator(item('x1')).scrollIntoViewIfNeeded();
    await tab.waitForTimeout(300);
    await tab.click(item('x1'), {button: 'right'});
    await tab.waitForSelector(`${MENU} [role=menuitem]`);
    assert.deepEqual(await menuLabels(tab), [ui('common.open'), ui('menu.openInColumn')]);
  });

  // ------------------------------------------------------------ touch

  test('a long press opens the menu on a phone', async () => {
    const {tab} = await make(['mq'], undefined, PHONE);
    await tab.click('#btn-menu');
    await tab.waitForSelector(item('mq'), {state: 'visible'});
    await tab.waitForTimeout(600);   // the drawer slides in
    const row = tab.locator(item('mq'));
    await row.scrollIntoViewIfNeeded();
    const box = (await row.boundingBox())!;
    const point = {x: box.x + 60, y: box.y + 20, id: 1};
    const cdp = await tab.context().newCDPSession(tab);
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
    await tab.waitForTimeout(200);
    assert.equal(await tab.$(MENU), null, 'not yet: a tap is not a long press');
    await tab.waitForSelector(MENU, {timeout: 3000});
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    assert.ok(await tab.$(MENU), 'lifting the finger does not dismiss it');
    assert.ok(await tab.evaluate(() => panes.every((p: any) => p.id !== 'mq')), 'and did not open the session');
  });

  test('a quick tap still opens the session', async () => {
    const {tab} = await make(['mr'], undefined, PHONE);
    await tab.click('#btn-menu');
    await tab.waitForSelector(item('mr'), {state: 'visible'});
    await tab.waitForTimeout(600);
    await tab.tap(item('mr'));
    await tab.waitForFunction(() => panes.some((p: any) => p.id === 'mr'));
    assert.equal(await tab.$(MENU), null);
  });
});
