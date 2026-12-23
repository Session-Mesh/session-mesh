// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The session list's progressive loading in a real page (static/sessions-progress.ts wired by app.js),
// on a throwaway mesh-web and native PTY host:
//   - after a server restart the status line says so within seconds, then empties once listed;
//   - with a slow /api/sessions the restored terminal attaches and the known rows show before the
//     list arrives;
//   - a provisional row cannot be renamed before the list arrives;
//   - the retry button of a slow row hands the focus to its row once the row is ready;
//   - 300 rows render without a long task, with a bounded number of rows in the DOM.
// Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import {errors as playwrightErrors, type Page} from 'playwright-core';
import {TerminalMesh, skip, withoutSince} from './terminal-browser-lib.ts';

const VIEW = {width: 1280, height: 800};
let mesh: TerminalMesh;

before(async () => {
  if (skip) return;
  mesh = new TerminalMesh();
  await mesh.start();
  await mesh.newShell('alpha');
  await mesh.newShell('beta');
});
after(async () => { await mesh?.stop(); });

// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: {conn: {terminal: object | null} | null} | null;
declare const inventoryLoaded: boolean;
declare const data: {mesh: Record<string, any>[]};
declare const renameReceipts: Map<string, any>;
declare const meshContext: unknown;
declare function listedLegacyInput(session: unknown): boolean;
declare function find(name: string): unknown;
declare function label(session: unknown): string;
declare function renameReceiptSettled(receipt: unknown, row: unknown, issue: number, now: number): boolean;
declare function expireRenameReceipt(id: string, receipt: unknown): void;
declare function refreshMountedSessionLabels(id: string): void;
declare function openFolderDialog(id: string): void;
declare function refresh(): Promise<unknown>;
const errors: string[] = [];
const watchErrors = (page: Page): void => { page.on('pageerror', error => errors.push(String(error))); };
after(() => { assert.deepEqual(errors, [], 'no error in the pages'); });
// These scenarios exercise a reachable device during a server restart, HTTP failure, or slow response.
// Chromium can report the device offline in a loopback-only test environment.
const onlineDevice = (): void => { Object.defineProperty(navigator, 'onLine', {get: () => true}); };
const statusText = (page: Page) => page.locator('#sessions-status .sessions-status-text').innerText();

describe('progressive session list', {skip}, () => {
  test('an expired rename receipt falls back to inventory and redraws', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    try {
      const actual = await page.evaluate(() => {
        const row = find('alpha') as Record<string, any>;
        row.label = 'inventory label';
        const button = document.querySelector<HTMLButtonElement>('#list .item[data-id="alpha"]');
        button?.focus();
        const receipt = {created:row.created, label:'confirmed label', afterIssue:0,
          expiresAt:performance.now() + 30_000, context:meshContext, timer:0};
        renameReceipts.set(row.id, receipt);
        refreshMountedSessionLabels(row.id);
        const visible = label(row);
        receipt.expiresAt = performance.now() - 1;
        expireRenameReceipt(row.id, receipt);
        return {visible, expired:label(row), active:document.activeElement === button,
          rowLabel:button?.querySelector('.name')?.textContent};
      });
      assert.deepEqual(actual,{visible:'confirmed label',expired:'inventory label',active:true,rowLabel:'inventory label'});
    } finally { await page.context().close(); }
  });

  test('folder dialog edits the effective confirmed label through the rename receipt path', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    let request: Record<string, unknown> | null = null;
    try {
      await page.evaluate(() => {
        const row = find('alpha') as Record<string, any>;
        row.label = 'inventory label';
        renameReceipts.set(row.id, {created:row.created, label:'confirmed label', afterIssue:0,
          expiresAt:performance.now() + 30_000, context:meshContext, timer:0});
      });
      await page.evaluate(() => openFolderDialog('alpha'));
      const input = page.locator('#form-folder input[name="sessionlabel"]');
      assert.equal(await input.inputValue(),'confirmed label');
      await input.fill('inventory label');
      await page.route('**/api/organize', async route => {
        request = route.request().postDataJSON() as Record<string, unknown>;
        const response = await route.fetch();
        await route.fulfill({response});
      });
      await page.locator('#folder-save').click();
      await page.waitForFunction(() => !document.querySelector<HTMLDialogElement>('#dlg-folder')?.open);
      assert.equal(request?.op,'rename');
      assert.equal(request?.label,'inventory label');
      assert.equal(request?.expected_created,await page.evaluate(() => (find('alpha') as {created:number}).created));
    } finally { await page.context().close(); }
  });

  test('an inline rename is refused when its session name now belongs to another incarnation', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    let requests = 0;
    try {
      await page.route('**/api/organize', async route => {
        requests++;
        await route.continue();
      });
      await page.locator('#list .item[data-id="beta"] .name').dblclick();
      await page.evaluate(() => {
        // Keep the edit and the simulated incarnation replacement in one browser turn.
        // A background list redraw may otherwise detach Playwright's input between fill and press.
        const input = document.querySelector<HTMLInputElement>('#list .item[data-id="beta"] input.rename');
        if (!input) throw new Error('inline rename editor missing');
        input.value = 'stale rename';
        const row = find('beta') as Record<string, any>;
        data.mesh = data.mesh.map(entry => entry.id === row.id ? {...entry, created:row.created + 1} : entry);
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
      });
      await page.waitForFunction(() => document.querySelector('#list input.rename') === null);
      await page.waitForTimeout(100);
      assert.equal(requests,0,'the stale editor does not submit a rename request');
    } finally { await page.context().close(); }
  });

  test('rename receipt reconciliation respects stale absence, identity and expiry', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    try {
      const actual = await page.evaluate(() => {
        const receipt = {created:123, label:'saved', afterIssue:10, expiresAt:30_000};
        return [
          renameReceiptSettled(receipt, {created:123,label:'saved'}, 10, 1),
          renameReceiptSettled(receipt, undefined, 11, 29_999),
          renameReceiptSettled(receipt, {created:124,label:'saved'}, 11, 29_999),
          renameReceiptSettled(receipt, {created:123,label:'older'}, 11, 29_999),
          renameReceiptSettled(receipt, {created:123,label:'saved'}, 11, 29_999),
          renameReceiptSettled(receipt, undefined, 11, 30_000),
        ];
      });
      assert.deepEqual(actual,[false,false,false,false,true,true]);
    } finally { await page.context().close(); }
  });
  test('rename remains responsive while an inventory request is delayed', {timeout: 45_000}, async () => {
    // Settle beta's terminal before editing, so a late socket-open focus cannot blur the editor.
    const page = await mesh.openPage('beta', VIEW, undefined, watchErrors);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let intercepted!: () => void;
    const started = new Promise<void>(resolve => { intercepted = resolve; });
    let failedRefresh!: () => void, releaseLater!: () => void;
    const failureSeen = new Promise<void>(resolve => { failedRefresh = resolve; });
    const laterBlocked = new Promise<void>(resolve => { releaseLater = resolve; });
    let inventoryCalls = 0;
    const renamePosts: Array<{op: string; id: string; label: string}> = [];
    let postStarted = 0, postFinished = 0, postStatus = 0;
    try {
      await page.waitForFunction(() => inventoryLoaded && document.querySelector('#list .item[data-id="beta"]:not(.row-loading)') !== null);
      await page.route('**/api/sessions*', async route => {
        inventoryCalls++;
        if (inventoryCalls === 2) { await route.fulfill({status:503}); failedRefresh(); return; }
        if (inventoryCalls > 2) { await laterBlocked; await route.continue().catch(() => {}); return; }
        const response = await route.fetch(); // capture the inventory before the rename
        intercepted();
        await blocked;
        await route.fulfill({response}).catch(() => {});
      });
      await page.route('**/api/organize', async route => {
        const {op, id, label} = route.request().postDataJSON();
        renamePosts.push({op, id, label});
        postStarted = Date.now();
        const response = await route.fetch();
        postStatus = response.status();
        postFinished = Date.now();
        await route.fulfill({response});
      });
      await page.evaluate(() => { void refresh(); });
      await Promise.race([started, new Promise<never>((_,reject) => setTimeout(() => reject(new Error('inventory not intercepted')), 10_000))]);
      type RenameProbe = {
        renameTicks: number[];
        renameTimer: number;
        taskOverlap: (start: number, end: number) => boolean | null;
      };
      await page.evaluate(() => {
        const probe = window as unknown as RenameProbe;
        const tasks: Array<{start: number; end: number}> = [];
        const record = (entries: PerformanceEntry[]) => {
          for (const entry of entries) tasks.push({start: entry.startTime, end: entry.startTime + entry.duration});
        };
        const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
          ? new PerformanceObserver(list => record(list.getEntries())) : null;
        observer?.observe({type: 'longtask'});
        // False means no overlapping entry was observed by sampling time. The renderer may still have stalled.
        probe.taskOverlap = (start, end) => {
          if (!observer) return null;
          record(observer.takeRecords());
          observer.disconnect();
          return tasks.some(task => task.start < end && task.end > start);
        };
        probe.renameTicks = [performance.now()];
        probe.renameTimer = window.setInterval(() => probe.renameTicks.push(performance.now()),50);
      });
      await page.locator('#list .item[data-id="beta"] .name').dblclick();
      const input = page.locator('#list .item[data-id="beta"] input.rename');
      await input.fill('renamed synthetic session');
      // The editor closes before save starts. Observe the response and the rendered
      // receipt while the stale inventory is still held, even on a busy runner.
      await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST'
          && new URL(response.url()).pathname === '/api/organize', {timeout: 5000}).catch(cause => {
            if (!(cause instanceof playwrightErrors.TimeoutError)) throw cause;
            throw new Error(`Rename response timed out: postStarted=${Boolean(postStarted)}, ` +
              `postFinished=${Boolean(postFinished)}, postStatus=${postStatus}`, {cause});
          }),
        input.press('Enter'),
      ]);
      await page.waitForFunction(() => document.querySelector('#list input.rename') === null
        && document.querySelector('#list .item[data-id="beta"] .name')?.textContent === 'renamed synthetic session'
        && (window as unknown as {renameTicks: number[]}).renameTicks.length >= 2, undefined, {timeout: 5000});
      assert.ok(postStarted && postFinished, 'organize completed while the inventory is held');
      assert.equal(postStatus,200,'organize succeeded');
      const {heartbeat, gapStart, overlap} = await page.evaluate(() => {
        const probe = window as unknown as RenameProbe;
        window.clearInterval(probe.renameTimer);
        if (probe.renameTicks.length < 2) throw new Error('heartbeat did not run');
        const gaps = probe.renameTicks.slice(1).map((tick,i) => tick - probe.renameTicks[i]!);
        const heartbeat = Math.max(...gaps);
        const i = gaps.indexOf(heartbeat);
        const start = probe.renameTicks[i]!;
        return {heartbeat, gapStart: Math.round(start - probe.renameTicks[0]!),
          overlap: probe.taskOverlap(start, probe.renameTicks[i + 1]!)};
      });
      assert.ok(heartbeat < 1000, `the browser thread responds (${heartbeat} ms), ` +
        `POST=${postFinished - postStarted} ms, gapStart=+${gapStart} ms, observedLongTaskOverlap=${overlap ?? 'unsupported'}`);
      const label = await page.locator('#list .item[data-id="beta"] .name').innerText();
      console.log(`rename POST ${postFinished-postStarted} ms, heartbeat ${Math.round(heartbeat)} ms, label while blocked: ${label}`);
      assert.equal(label,'renamed synthetic session','successful rename is visible before a delayed listing');
      const replacementLabel = await page.evaluate(() => {
        const row = find('beta') as {created:number; label:string};
        return label({...row, created:row.created + 1, label:'replacement session'});
      });
      assert.equal(replacementLabel,'replacement session','a different incarnation never gets the receipt');
      release();
      await failureSeen;
      await page.waitForTimeout(100);
      assert.equal(await page.locator('#list .item[data-id="beta"] .name').innerText(),
        'renamed synthetic session','stale inventory and failed refresh do not erase the receipt');
      assert.deepEqual(renamePosts, [{op:'rename', id:'beta', label:'renamed synthetic session'}]);
    } finally {
      release();
      releaseLater();
      await page.unrouteAll({behavior:'ignoreErrors'});
      await page.context().close();
    }
  });
  for (const later of ['failure', 'invalid receipt'] as const) test(`a successful rename remains visible after a later ${later}`, {timeout:45_000}, async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    const firstName = `first confirmed ${later}`;
    let releaseInventory!: () => void, secondFailed!: () => void;
    const inventoryHeld = new Promise<void>(resolve => { releaseInventory = resolve; });
    const secondAnswered = new Promise<void>(resolve => { secondFailed = resolve; });
    let attempts = 0;
    try {
      if (later === 'invalid receipt') await page.evaluate(() => {
        const probe = window as unknown as {invalidRenameProcessed:boolean};
        probe.invalidRenameProcessed = false;
        const original = Response.prototype.json;
        Response.prototype.json = async function (...args) {
          const value = await original.apply(this,args);
          if (new URL(this.url).pathname === '/api/organize' && value === null)
            setTimeout(() => { probe.invalidRenameProcessed = true; },0);
          return value;
        };
      });
      await page.route('**/api/sessions*', async route => { await inventoryHeld; await route.continue().catch(() => {}); });
      await page.route('**/api/organize', async route => {
        attempts++;
        if (attempts === 1) {
          const response = await route.fetch();
          assert.equal(response.status(),200);
          await route.fulfill({response});
        } else {
          if (later === 'failure') await route.fulfill({status:503,body:'unavailable'});
          else await route.fulfill({status:200,contentType:'application/json',body:'null'});
          secondFailed();
        }
      });
      const edit = async (value: string) => {
        await page.locator('#list .item[data-id="alpha"] .name').dblclick();
        const input = page.locator('#list .item[data-id="alpha"] input.rename');
        await input.fill(value); await input.press('Enter');
      };
      await edit(firstName);
      await page.waitForFunction(name => document.querySelector('#list .item[data-id="alpha"] .name')?.textContent === name,
        firstName, {timeout:10_000});
      await edit(`second rejected ${later}`);
      await Promise.race([secondAnswered, new Promise<never>((_,reject) => setTimeout(() => reject(new Error('second answer not observed')),10_000))]);
      if (later === 'invalid receipt')
        await page.waitForFunction(() => (window as unknown as {invalidRenameProcessed:boolean}).invalidRenameProcessed,undefined,{timeout:10_000});
      await page.waitForFunction(name => document.querySelector('#list .item[data-id="alpha"] .name')?.textContent === name,
        firstName,{timeout:10_000});
      assert.equal(attempts,2);
    } finally {
      releaseInventory();
      await page.unrouteAll({behavior:'ignoreErrors'});
      await page.context().close();
    }
  });
  test('an older rename response cannot replace a newer confirmed name', {timeout:45_000}, async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    let releaseFirst!: () => void, releaseInventory!: () => void, firstSaved!: () => void, firstDelivered!: () => void;
    const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
    const inventoryHeld = new Promise<void>(resolve => { releaseInventory = resolve; });
    const firstCommitted = new Promise<void>(resolve => { firstSaved = resolve; });
    const delivered = new Promise<void>(resolve => { firstDelivered = resolve; });
    let attempts = 0;
    try {
      await page.evaluate(() => {
        const probe = window as unknown as {renameReceiptReads: number};
        probe.renameReceiptReads = 0;
        const original = Response.prototype.json;
        Response.prototype.json = async function (...args) {
          const value = await original.apply(this,args);
          if (new URL(this.url).pathname === '/api/organize' && value?.sessions?.alpha) {
            const row = value.sessions.alpha, saved = row.label;
            let seen = false;
            Object.defineProperty(row,'label',{get() { if (!seen) { seen = true; probe.renameReceiptReads++; } return saved; }, configurable:true});
          }
          return value;
        };
      });
      await page.route('**/api/sessions*', async route => { await inventoryHeld; await route.continue().catch(() => {}); });
      await page.route('**/api/organize', async route => {
        attempts++;
        const response = await route.fetch();
        assert.equal(response.status(),200);
        if (attempts === 1) { firstSaved(); await firstHeld; await route.fulfill({response}); firstDelivered(); }
        else await route.fulfill({response});
      });
      const edit = async (value: string) => {
        await page.locator('#list .item[data-id="alpha"] .name').dblclick();
        const input = page.locator('#list .item[data-id="alpha"] input.rename');
        await input.fill(value); await input.press('Enter');
      };
      await edit('first rename'); await firstCommitted;
      await edit('second rename');
      await page.waitForFunction(() => document.querySelector('#list .item[data-id="alpha"] .name')?.textContent === 'second rename');
      releaseFirst(); await delivered;
      await page.waitForFunction(() => (window as unknown as {renameReceiptReads:number}).renameReceiptReads >= 2);
      assert.equal(await page.locator('#list .item[data-id="alpha"] .name').innerText(),'second rename');
      assert.equal(attempts,2);
    } finally {
      releaseFirst(); releaseInventory();
      await page.unrouteAll({behavior:'ignoreErrors'});
      await page.context().close();
    }
  });
  test('a server restart shows in the status line within seconds, and clears once listed', async () => {
    const page = await mesh.openPage('alpha', VIEW, onlineDevice, watchErrors);
    await page.waitForFunction(() => document.querySelector('#sessions-status .sessions-status-text')?.textContent === '');
    const box = await page.locator('#sessions-status').boundingBox();
    const listTop = (await page.locator('#list').boundingBox())!.y;
    const restarted = Date.now();
    const restart = mesh.restartServer(1500);
    await page.waitForFunction(() => (document.querySelector('#sessions-status .sessions-status-text')?.textContent ?? '') !== '',
      undefined, {timeout: 5000});
    const shownAfter = Date.now() - restarted;
    const said = await statusText(page);
    assert.match(said, /^(Server unreachable\.|Server unreachable\. Trying again…|The server restarted: loading the session list…)$/, said);
    assert.doesNotMatch(said, /\d:\d/, 'no clock time in the announced message');
    assert.equal(await page.locator('#sessions-status button').count(), 0, 'the poller reconnects automatically');
    assert.equal((await page.locator('#list').boundingBox())!.y, listTop, 'the line has reserved height: the list did not move');
    assert.equal((await page.locator('#sessions-status').boundingBox())!.height, box!.height);
    await restart;
    await page.waitForFunction(() => (document.querySelector('#sessions-status .sessions-status-text')?.textContent ?? '') === '',
      undefined, {timeout: 60_000});
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 30_000});
    console.log(`status line shown ${shownAfter} ms after the restart began`);
    await page.context().close();
  });

  test('a failed mobile refresh recovers without a retry button', async () => {
    const page = await mesh.signIn({width: 390, height: 844}, onlineDevice, watchErrors, {phone: true});
    try {
      await page.locator('#btn-menu').click();
      let requests = 0;
      await page.route('**/api/sessions*', async route => {
        requests += 1;
        if (requests === 1) await route.fulfill({status: 503});
        else await route.continue();
      });
      await page.waitForFunction(() => document.querySelector('#sessions-status')?.getAttribute('data-tone') === 'bad');
      assert.equal(await page.locator('#sessions-status button').count(), 0);
      await page.waitForFunction(() => document.querySelector('#sessions-status')?.classList.contains('idle'));
      assert.ok(requests >= 2, 'refresh retried automatically');
    } finally {
      await page.context().close();
    }
  });

  test('with a slow listing, terminals attach and known rows show before the list arrives', async () => {
    const page = await mesh.openPage('alpha', VIEW, onlineDevice, watchErrors);   // the layout and the known sessions are saved
    await page.waitForFunction(() => {
      const known = JSON.parse(localStorage.getItem('mesh.knownSessions') ?? '{}');
      return known.rows?.some((row: {name: string; pty_capabilities?: string[]}) =>
        row.name === 'alpha' && row.pty_capabilities?.includes('acknowledged_input_v2'));
    });
    const delay = 8000;
    let answered = 0;
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      await new Promise(resolve => setTimeout(resolve, delay));
      answered = Date.now();
      await route.fulfill({response});
    });
    const reloaded = Date.now();
    await page.reload();
    await page.locator('#list .item[data-id="beta"]').waitFor({timeout: 10_000});
    const rowsAfter = Date.now() - reloaded;
    assert.equal(answered, 0, 'rows shown before any listing answered');
    assert.ok(await page.locator('#list .item[data-id="alpha"].row-loading').count() >= 1, 'marked as loading');
    assert.match(await statusText(page), /Loading the session list: 2 sessions known on this device/);
    // A row not listed yet is not renamed: no editor, no request to the server.
    const organized: string[] = [];
    page.on('request', request => { if (request.url().includes('/api/organize')) organized.push(request.url()); });
    const edited = await page.evaluate(() => {
      // A bare dblclick event: real clicks would also open the row's pane, whose terminal takes the focus.
      document.querySelector('#list .item[data-id="beta"] .name')!.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
      const input = document.querySelector<HTMLInputElement>('#list input.rename');
      if (!input) return false;
      input.value = 'renamed early';
      input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
      return true;
    });
    await page.waitForTimeout(500);
    assert.equal(edited, false, 'no rename editor on a provisional row');
    assert.deepEqual(organized, []);
    assert.equal(answered, 0, 'checked before the listing answered');
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1, undefined, {timeout: 6000});
    const attachedAfter = Date.now() - reloaded;
    assert.equal(answered, 0, `terminal attached (${attachedAfter} ms) before the listing answered`);
    assert.match(await page.evaluate(() => localTerminalSockets.get(active?.conn?.terminal)?.url ?? ''), /[?&]input_ack=2(?:&|$)/,
      'the early attachment is ACK-bound, not raw');
    await page.waitForFunction(() => document.querySelector('#list .item.row-loading') === null, undefined, {timeout: 60_000});
    console.log(`rows ${rowsAfter} ms, terminal ${attachedAfter} ms, list ${answered - reloaded} ms after reload`);
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await page.context().close();
  });

  for (const invalid of ['not-an-incarnation', null, 'missing'] as const) test(`invalid cached ACK identity (${invalid}) cannot open a socket before the listing`, async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    await page.evaluate((invalid) => {
      const known = JSON.parse(localStorage.getItem('mesh.knownSessions')!);
      const alpha = known.rows.find((row: {name: string}) => row.name === 'alpha');
      if (invalid === 'missing') delete alpha.created;
      else alpha.created = invalid;
      alpha.pty_capabilities = ['acknowledged_input_v2'];
      localStorage.setItem('mesh.knownSessions', JSON.stringify(known));
    }, invalid);
    const sockets: string[] = [];
    page.on('websocket', socket => {if (/^\/ws\/[^/]+$/.test(new URL(socket.url()).pathname)) sockets.push(socket.url());});
    let answered = false;
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      await new Promise(resolve => setTimeout(resolve, 2500));
      answered = true;
      await route.fulfill({response});
    });
    await page.reload();
    await page.locator('#list .item[data-id="alpha"].row-loading').waitFor();
    await page.waitForTimeout(400);
    assert.equal(answered, false);
    assert.deepEqual(sockets, [], 'malformed cached capability cannot select either transport');
    await page.waitForFunction(() => inventoryLoaded && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1);
    assert.match(await page.evaluate(() => localTerminalSockets.get(active?.conn?.terminal)?.url ?? ''), /[?&]input_ack=2(?:&|$)/);
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await page.context().close();
  });

  test('stale positive ACK cache attempts only the old incarnation, never raw fallback', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('mesh.knownSessions') ?? '{}').rows
      ?.some((row: {name: string}) => row.name === 'alpha'));
    await page.evaluate(() => {
      const known = JSON.parse(localStorage.getItem('mesh.knownSessions')!);
      const alpha = known.rows.find((row: {name: string}) => row.name === 'alpha');
      alpha.created -= 1;
      alpha.pty_capabilities = ['acknowledged_input_v2'];
      localStorage.setItem('mesh.knownSessions', JSON.stringify(known));
    });
    const sockets: string[] = [];
    page.on('websocket', socket => {if (/^\/ws\/[^/]+$/.test(new URL(socket.url()).pathname)) sockets.push(socket.url());});
    let answered = false;
    let releaseListing!: () => void;
    const listingGate = new Promise<void>(resolve => { releaseListing = resolve; });
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      await listingGate;
      answered = true;
      await route.fulfill({response});
    });
    try {
      const earlySocket = page.waitForEvent('websocket', {timeout: 15_000,
        predicate: socket => /^\/ws\/[^/]+$/.test(new URL(socket.url()).pathname)});
      await page.reload();
      await page.locator('#list .item[data-id="alpha"].row-loading').waitFor();
      await earlySocket;
      assert.equal(answered, false);
      assert.ok(sockets.length > 0, 'attempted an early attachment');
      assert.ok(sockets.every(url => new URL(url).searchParams.get('input_ack') === '2'),
        `no downgrade or raw fallback: ${sockets}`);
    } finally { releaseListing(); }
    await page.waitForFunction(() => inventoryLoaded && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1,
      undefined, {timeout: 15_000});
    assert.match(await page.evaluate(() => localTerminalSockets.get(active?.conn?.terminal)?.url ?? ''), /[?&]input_ack=2(?:&|$)/);
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await page.context().close();
  });

  test('legacy cache waits; a separately observed legacy listing opens raw without an ACK attempt', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    await page.evaluate(() => {
      const known = JSON.parse(localStorage.getItem('mesh.knownSessions')!);
      const alpha = known.rows.find((row: {name: string}) => row.name === 'alpha');
      delete alpha.pty_capabilities;
      localStorage.setItem('mesh.knownSessions', JSON.stringify(known));
    });
    const sockets: string[] = [];
    page.on('websocket', socket => {if (/^\/ws\/[^/]+$/.test(new URL(socket.url()).pathname)) sockets.push(socket.url());});
    let answered = false;
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch({url: withoutSince(route.request().url())});
      const listing = await response.json() as {mesh: Record<string, unknown>[]};
      for (const row of listing.mesh) if (row.id === 'alpha') row.pty_capabilities = [];
      await new Promise(resolve => setTimeout(resolve, 2500));
      answered = true;
      await route.fulfill({response, json: listing});
    });
    await page.reload();
    await page.locator('#list .item[data-id="alpha"].row-loading').waitFor();
    await page.waitForTimeout(400);
    assert.equal(answered, false);
    assert.deepEqual(sockets, [], 'absence of cached ACK never authorizes raw input');
    await page.waitForFunction(() => inventoryLoaded && localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1);
    assert.ok(sockets.length > 0 && sockets.every(url => !new URL(url).searchParams.has('input_ack')),
      `only the separately observed legacy row chose raw input: ${sockets}`);
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await page.context().close();
  });

  test('a cached ACK attachment is never downgraded by a same-incarnation legacy-looking listing', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('mesh.knownSessions') ?? '{}').rows
      ?.some((row: {name: string; pty_capabilities?: string[]}) =>
         row.name === 'alpha' && row.pty_capabilities?.includes('acknowledged_input_v2')));
    const sockets: string[] = [];
    page.on('websocket', socket => {if (/^\/ws\/[^/]+$/.test(new URL(socket.url()).pathname)) sockets.push(socket.url());});
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch({url: withoutSince(route.request().url())});
      const listing = await response.json() as {mesh: Record<string, unknown>[]};
      for (const row of listing.mesh) if (row.id === 'alpha') row.pty_capabilities = [];
      await new Promise(resolve => setTimeout(resolve, 1800));
      await route.fulfill({response, json: listing});
    });
    await page.reload();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === 1 && inventoryLoaded,
      undefined, {timeout: 15_000});
    assert.ok(sockets.length > 0 && sockets.every(url => new URL(url).searchParams.get('input_ack') === '2'),
      `observed omission did not replace the opted-in attachment with raw: ${sockets}`);
    assert.equal(await page.evaluate(() => listedLegacyInput(find('alpha'))), false,
      'another pane cannot select raw for an actor that already attempted ACK');
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await page.context().close();
  });

  test('the retry button of a slow row: once the row is ready, the focus is on the row, not the page', async () => {
    const page = await mesh.openPage('alpha', VIEW, undefined, watchErrors);
    let slow = true;
    await page.route('**/api/sessions*', async route => {
      // Full answers only: a delta (an answer to `since`) would not carry beta's row to mark.
      const response = await route.fetch({url: withoutSince(route.request().url())});
      const listing = await response.json() as {mesh: Record<string, unknown>[]};
      if (slow) for (const row of listing.mesh) if (row.id === 'beta') row.state = 'slow';
      await route.fulfill({response, json: listing});
    });
    const retry = page.locator('#list .row-retry[data-retry="beta"]');
    await retry.waitFor({timeout: 15_000});
    await retry.focus();
    slow = false;
    await page.keyboard.press('Enter');
    await retry.waitFor({state: 'detached', timeout: 15_000});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const focused = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('#list .item')?.dataset.id
      ?? document.activeElement?.tagName);
    assert.equal(focused, 'beta');
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await page.context().close();
  });

  test('300 rows render without a long task and keep the DOM bounded', async () => {
    const created = Date.now() / 1000;
    const page = await mesh.signIn(VIEW, () => {
      const tasks: number[] = [];
      (globalThis as unknown as {longTasks: number[]}).longTasks = tasks;
      new PerformanceObserver(list => { for (const entry of list.getEntries()) tasks.push(entry.duration); })
        .observe({type: 'longtask', buffered: true});
    }, watchErrors, {routes: async target => {
      await target.route('**/api/sessions*', async route => {
        const response = await route.fetch();
        const listing = await response.json() as {mesh: Record<string, unknown>[]};
        const now = Date.now() / 1000;
        for (let i = 0; i < 300; i++) {
          listing.mesh.push({kind: 'mesh', id: `synthetic-${i}`, name: `synthetic-${i}`, created: created - i, activity: now - i * 7,
            attached: 0, cwd: `/tmp/project-${i % 17}`, agent: null, known_agent: null, folder: null, rank: null, notice: null});
        }
        await route.fulfill({response, json: listing});
      });
    }});
    // Only authoritative Mesh rows are draggable. A provisional row changes markup
    // on confirmation, which is not an unchanged refresh of the keyed list.
    await page.locator('#list .item[data-id="synthetic-0"][draggable="true"]').waitFor({timeout: 30_000});
    await page.waitForTimeout(1000);
    const initial = await page.evaluate(() => (globalThis as unknown as {longTasks: number[]}).longTasks.splice(0));
    const firstRows = await page.locator('#list .item').count();
    // Several refreshes and a scroll to the end, measured on their own.
    const scrolled = await page.evaluate(async () => {
      const box = document.querySelector('#list')!;
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      let added = 0;
      const observer = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) if ((node as Element).matches?.('.item')) added++;
      });
      observer.observe(box, {childList: true, subtree: true});
      for (let i = 0; i < 3; i++) { await (globalThis as unknown as {refresh: () => Promise<unknown>}).refresh(); await frame(); await frame(); }
      observer.disconnect();
      const rebuilt = added;
      // Scroll through the whole list: every synthetic row must be rendered at some position, and
      // the number of rows in the DOM must stay bounded at each one.
      const seen = new Set<string>();
      let most = 0;
      const rendered = () => [...box.querySelectorAll('.item')].map(row => (row as HTMLElement).dataset.id ?? '');
      for (let y = 0; y <= box.scrollHeight; y += 200) {
        box.scrollTop = y;
        await frame(); await frame();
        const ids = rendered();
        most = Math.max(most, ids.length);
        for (const id of ids) if (id.startsWith('synthetic-')) seen.add(id);
      }
      return {rows: most, seen: seen.size, rebuilt};
    });
    await page.waitForTimeout(500);
    const later = await page.evaluate(() => (globalThis as unknown as {longTasks: number[]}).longTasks.splice(0));
    console.log(`300 rows: ${firstRows} rows in the DOM at first, at most ${scrolled.rows} while scrolling, ${scrolled.rebuilt} replaced by 3 refreshes; long tasks at load ${JSON.stringify(initial.map(Math.round))}, after ${JSON.stringify(later.map(Math.round))}`);
    assert.ok(firstRows < 150, `bounded DOM (${firstRows} rows)`);
    assert.ok(scrolled.rows < 150, `bounded DOM while scrolling (${scrolled.rows} rows)`);
    assert.equal(scrolled.seen, 300, 'scrolling through the list reaches every row');
    assert.ok(scrolled.rebuilt < firstRows / 2, `three refreshes replaced ${scrolled.rebuilt} of ${firstRows} rows: keyed, not rebuilt`);
    assert.deepEqual(later, [], 'no long task while refreshing and scrolling');
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await page.context().close();
  });
});
