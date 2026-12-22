// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Browser seam: the actual Mesh template, app and controller on an isolated test server.
// Replaces tests/browser/test_pane_actions_acceptance.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD (skipped without the browser).
//
// The Python test replaced ptyhost.attach_info and ptyhost.request inside the server process. Here a FakeAttach
// (tests/browser-fixtures/batch2-support.ts) stands between the server and the native host on the host's socket: it
// rewrites the capabilities of the host's listing and answers an attach with the same in-memory echo stream.
import assert from 'node:assert/strict';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import type {Browser, BrowserContext, Page} from 'playwright-core';
import {closeContexts, FakeAttach, type FakeAttachOptions, gotoOk, launchBrowser, ownerPost, signedContext, skip, sleep, ui, waitFor} from './browser-fixtures/batch2-support.ts';
import {TerminalMesh, withoutSince} from './terminal-browser-lib.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const data: any;
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: any;
declare const panes: any[];
declare const paneMenuHolds: Set<unknown>;
declare const paneInput: any;
declare const inventoryLoaded: boolean;
declare const sessionRequestGate: {consider(requests: object[]): Promise<void>; reconsider(id: string): Promise<void>};
declare function refresh(): Promise<void>;
declare const adlg: HTMLDialogElement;
declare const capActive: any;
declare let lineRecovery: any;
declare function $(selector: string): HTMLElement;
declare function addPane(id: string): void;
declare function setActive(pane: unknown): void;
declare function renderLineStatus(): void;
declare function checkClientVersion(version: string): void;
declare function safeToReload(): boolean;
declare function reloadHolds(): {kind: string}[];

const TERMINAL_TEXT = (marker: string): boolean => {
  const buffer = active?.term?.buffer?.active;
  if (!buffer) return false;
  let text = '';
  for (let i = 0; i < buffer.length; i += 1) text += buffer.getLine(i)?.translateToString(true) || '';
  return text.includes(marker);
};
const CONNECTED = (id: string): boolean => active?.id === id && localTerminalSockets.get(active.conn?.terminal)?.readyState === WebSocket.OPEN;
const BOUND = (): boolean => active.conn.terminal.isBound(active.conn.name, active.conn.created)
  && !active.conn.replayPending && !active.conn.replaying && !active.conn.draining;
// FakeAttach intentionally provides a limited stream, so its v1 ACK confirmation,
// rather than a full terminal binding, admits this fixture's deliberate input.
const ACK_READY = (id: string): boolean => {
  (window as any).__ackReadyObserved = true;
  const c = active?.conn;
  return active?.id === id && c?.terminal?.isOpen() && active.inputAck?.attached
    && active.inputAck.state === 'ready' && active.inputAck.pendingBytes === 0
    && !c.replayPending && !c.replaying && !c.draining;
};

describe('pane actions in the real app', {skip}, () => {
  let mesh: TerminalMesh;
  let browser: Browser;
  const contexts: BrowserContext[] = [];
  let fake: FakeAttach | null = null;
  // A fresh mesh per test, as the Python fixture gave: persisted layout and session state never leaks into the next test.
  before(async () => { browser = await launchBrowser(); });
  after(async () => { await browser?.close(); });
  beforeEach(async () => { mesh = new TerminalMesh(); await mesh.start(); });
  afterEach(async () => {
    await closeContexts(contexts);
    if (fake) { await fake.uninstall(); fake = null; }
    await mesh.stop();
  });

  const shell = (name: string): Promise<unknown> => ownerPost(mesh, '/api/new', {preset: 'shell', cwd: mesh.home, name});
  async function install(options: FakeAttachOptions): Promise<FakeAttach> {
    fake = new FakeAttach(options);
    await fake.install(mesh);
    return fake;
  }
  async function newPage(options: Parameters<typeof signedContext>[2] = {}): Promise<Page> {
    const context = await signedContext(browser, mesh, options);
    contexts.push(context);
    return context.newPage();
  }
  const errorsOf = (tab: Page): string[] => { const errors: string[] = []; tab.on('pageerror', error => errors.push(String(error))); return errors; };

  /** Type on the real keyboard sink of xterm (it keeps its native textarea off-screen), not through Pane.send(). */
  async function typeTerminal(tab: Page, text: string): Promise<void> {
    await tab.locator('.pane.active .xterm-helper-textarea').evaluate(element => (element as HTMLElement).focus());
    await tab.keyboard.type(text);
    await tab.keyboard.press('Enter');
  }

  async function sessionReviewer(tab: Page, phone: boolean) {
    let requests: {id: string}[] = [];
    await tab.route('**/api/sessions*', async route => {
      const response = await route.fetch({url: withoutSince(route.request().url())});
      await route.fulfill({response, json: {...await response.json(), sessionRequests: requests}});
    });
    const dialog = tab.getByRole('dialog', {name: ui('paneActions.sessionRequest.title')});
    const filter = tab.locator('[data-session-filter="decisions"]');
    return async (request: {id: string; [key: string]: unknown}): Promise<void> => {
      if (phone && !requests.length) await tab.locator('#btn-menu').tap();
      requests = [request];
      await tab.evaluate(() => refresh());
      if (!phone) return dialog.waitFor();
      await tab.locator('#btn-menu[data-badge="1"]').waitFor();
      if (await filter.getAttribute('aria-pressed') !== 'true') await filter.tap();
      const row = tab.locator(`[data-mobile-decision="session"][data-request-id="${request.id}"]`);
      await row.waitFor();
      assert.equal(await dialog.isVisible(), false);
      await row.tap();
      await dialog.waitFor();
    };
  }

  test('configured session requests show full details before sending an owner decision', {timeout: 60_000}, async () => {
    const tab = await newPage({viewport: {width: 390, height: 640}, hasTouch: true, isMobile: true});
    const decisions: unknown[] = [];
    const review = await sessionReviewer(tab, true);
    const claimNonce = 'review-claim-nonce-example';
    await tab.route('**/api/session-actions/*/claim', route => route.fulfill({json: {claim_nonce: claimNonce}}));
    await tab.route('**/api/session-actions/*/decision', route => {
      decisions.push(route.request().postDataJSON());
      if (decisions.length === 1 || route.request().url().includes("/pending-title/"))
        return route.fulfill({status: 202, json: {request: {state: 'executing'}}});
      if (decisions.length === 2)
        return route.fulfill({json: {request: {state: 'completed', result: {id: 'review-session', title_error: 'unconfirmed'}}}});
      return route.fulfill({json: {}});
    });
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => inventoryLoaded);

    const base = {state: 'pending', preset: 'codex', source: {id: 'requesting-agent'}};
    const prompt = '<img src=x onerror=alert(1)>\n' + 'Long prompt line\n'.repeat(250) + 'End\u202e.';
    const create = {...base, id: 'configure-session', action: 'create', cwd: '/projects/destination',
      name: 'review-session', title: 'Revue réseau', account: 'work', account_label: 'Work account',
      initial_prompt: prompt, effort: 'high', model: 'gpt-test', options: '--no-alt-screen', options_revision: 'reviewed'};
    const dialog = tab.getByRole('dialog', {name: ui('paneActions.sessionRequest.title')});
    await review(create);
    assert.deepEqual(decisions, []);
    const details = dialog.locator('dl');
    assert.deepEqual(await details.locator('dt').allTextContents(), [
      'name', 'titleLabel', 'folder', 'account', 'model', 'effort', 'options', 'initialPrompt',
    ].map(key => ui(`paneActions.sessionRequest.${key}`)));
    assert.deepEqual(await details.locator('pre').allTextContents(), [
      create.name, create.title, create.cwd, 'Work account (work)', create.model, create.effort, create.options,
      prompt.replace('\u202e', '<U+202E>'),
    ]);
    assert.equal(await dialog.locator('img').count(), 0);
    assert.equal(await details.evaluate(list => list.scrollHeight > list.clientHeight), true);
    await dialog.getByRole('button', {name: ui('paneActions.sessionRequest.allow')}).click();
    await tab.getByText(ui('paneActions.sessionRequest.titleSaveFailed'), {exact: true}).waitFor();
    assert.equal(decisions.length, 2);
    assert.deepEqual(decisions[0], {approve: true, claim_nonce: claimNonce,
      reviewed_details: true, reviewed_title: create.title, options_revision: 'reviewed'});
    assert.deepEqual(decisions[1], decisions[0]);

    const command = {...base, id: 'configure-shell', action: 'create', cwd: '/projects/destination',
      command: 'printf "%s" "hello"', options: '--no-alt-screen', options_revision: 'reviewed'};
    await review(command);
    assert.ok((await dialog.textContent())?.includes(
      ui('paneActions.sessionRequest.createCommandAtDestination', {agent: base.source.id})));
    assert.deepEqual(await dialog.locator('pre').allTextContents(), [command.cwd, command.command]);
    await tab.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});

    assert.equal(decisions.length, 2);

    const assignment = {...base, id: 'assign-folder', action: 'assign_folder', folder: 'Planning'};
    await review(assignment);
    assert.equal(decisions.length, 2);
    assert.ok((await dialog.textContent())?.includes(
      ui('paneActions.sessionRequest.assignFolder', {agent: base.source.id})));
    assert.deepEqual(await dialog.locator('dt').allTextContents(), [ui('paneActions.sessionRequest.listFolder')]);
    assert.deepEqual(await dialog.locator('pre').allTextContents(), [assignment.folder]);
    await Promise.all([
      tab.waitForResponse(response => response.url().endsWith('/assign-folder/decision') && response.ok()),
      dialog.getByRole('button', {name: ui('paneActions.sessionRequest.allow')}).click(),
    ]);
    await waitFor('folder decision', 5000, () => decisions.length === 3);
    assert.deepEqual(decisions[2], {approve: true, claim_nonce: claimNonce, reviewed_details: true});

    await review({...command, id: 'refuse-shell'});
    assert.deepEqual(await dialog.locator('pre').allTextContents(), [command.cwd, command.command]);
    await Promise.all([
      tab.waitForResponse(response => response.url().endsWith('/refuse-shell/decision') && response.ok()),
      dialog.getByRole('button', {name: ui('paneActions.sessionRequest.refuse')}).click(),
    ]);
    await waitFor('shell refusal', 5000, () => decisions.length === 4);
    assert.equal(decisions.length, 4);
    assert.deepEqual(decisions[3], {approve: false, claim_nonce: claimNonce, options_revision: 'reviewed'});

    const pending = {...create, id: 'pending-title'};
    await review(pending);
    await dialog.getByRole('button', {name: ui('paneActions.sessionRequest.allow')}).click();
    await tab.getByText(ui('paneActions.sessionRequest.launchPending'), {exact: true}).waitFor();
    assert.equal(decisions.length, 4 + 21);
    for (const decision of decisions.slice(4)) assert.deepEqual(decision, decisions[0]);
    await tab.evaluate(() => refresh());
    // The listing still advertises this accepted request. Neither the drawer nor
    // the global queue should offer it again, even if a stale tap reaches the gate.
    assert.equal(await tab.evaluate(() => data.sessionRequests[0]?.id), pending.id);
    await tab.locator('[data-mobile-decision="session"][data-request-id="pending-title"]').waitFor({state: 'detached'});
    assert.equal(await tab.locator('#btn-menu').getAttribute('data-badge'), '');
    assert.equal(await tab.locator('#pending-session-requests-count').textContent(), '0');
    assert.equal(await tab.locator('#btn-pending-session-requests').isVisible(), false);
    await tab.evaluate(id => sessionRequestGate.reconsider(id), pending.id);
    assert.equal(decisions.length, 4 + 21);
    assert.equal(await dialog.isVisible(), false);
  });

  test('a create request shows its session-list folder, binds it to the approval and reports placement failures (#899)', async () => {
    const tab = await newPage({viewport: {width: 1280, height: 800}});
    const decisions: unknown[] = [];
    const claimNonce = 'folder-claim-nonce-example';
    await tab.route('**/api/session-actions/*/claim', route => route.fulfill({json: {claim_nonce: claimNonce}}));
    await tab.route('**/api/session-actions/*/decision', route => {
      decisions.push(route.request().postDataJSON());
      const url = route.request().url();
      if (decisions.length === 1) return route.fulfill({status: 202, json: {request: {state: 'executing'}}});
      if (url.includes('/raced/'))
        return route.fulfill({json: {request: {state: 'completed', result: {id: 'raced', folder_error: 'unplaced'}}}});
      if (url.includes('/gone/'))
        return route.fulfill({json: {request: {state: 'failed', result: {error: 'Session list folder no longer exists: Brief'}}}});
      return route.fulfill({json: {request: {state: 'completed', result: {id: 'placed', folder: 'Planning'}}}});
    });
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => inventoryLoaded);
    const base = {state: 'pending', preset: 'codex', source: {id: 'requesting-agent'}, action: 'create', options_revision: 'reviewed'};
    const dialog = tab.getByRole('dialog', {name: ui('paneActions.sessionRequest.title')});
    const approve = async (request: Record<string, unknown>) => {
      const review = tab.evaluate(value => sessionRequestGate.consider([value]), request);
      await dialog.waitFor();
      const shown = [await dialog.locator('dt').allTextContents(), await dialog.locator('pre').allTextContents()];
      await dialog.getByRole('button', {name: ui('paneActions.sessionRequest.allow')}).click();
      await review;
      return shown;
    };
    assert.deepEqual(await approve({...base, id: 'placed', folder: 'Planning'}),
      [[ui('paneActions.sessionRequest.listFolder')], ['Planning']]);
    assert.deepEqual(decisions, [0, 1].map(() => ({approve: true, claim_nonce: claimNonce,
      reviewed_details: true, reviewed_folder: 'Planning', options_revision: 'reviewed'})));
    await approve({...base, id: 'raced', folder: 'Brief'});
    await tab.getByText(ui('paneActions.sessionRequest.folderPlacementFailed', {folder: 'Brief'}), {exact: true}).waitFor();
    await approve({...base, id: 'gone', folder: 'Brief'});
    await tab.getByText(ui('server.sessionListFolderGone', {folder: 'Brief'}), {exact: true}).waitFor();
  });

  for (const phone of [false, true]) {
    test(`YOLO launch and unlimited delegation display distinct owner warnings (${phone ? 'phone' : 'desktop'})`,
      () => checkYoloConsent(phone));
  }

  async function checkYoloConsent(phone: boolean) {
    const viewport = phone ? {width: 390, height: 640} : {width: 1280, height: 800};
    const tab = await newPage({viewport, hasTouch: phone, isMobile: phone});
    const decisions: unknown[] = [];
    const review = await sessionReviewer(tab, phone);
    const nonce = 'review-claim-nonce-example';
    await tab.route('**/api/session-actions/*/claim', route => route.fulfill({json: {claim_nonce: nonce}}));
    await tab.route('**/api/session-actions/*/decision', route => {
      decisions.push(route.request().postDataJSON());
      return route.fulfill({json: {}});
    });
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => inventoryLoaded);
    const common = {state: 'pending', model: null, source: {id: 'requester'}};
    const dialog = tab.getByRole('dialog', {name: ui('paneActions.sessionRequest.title')});
    await review({...common, id: 'yolo', action: 'create', preset: 'codex-yolo', folder: 'Planning', options_revision: 'reviewed'});
    assert.equal(await dialog.locator('.session-request-description.warn').textContent(),
      ui('paneActions.sessionRequest.createYolo', {agent: 'requester'}));
    assert.deepEqual(await dialog.locator('pre').allTextContents(), ['Planning']);
    await Promise.all([
      tab.waitForResponse(response => response.url().endsWith('/yolo/decision') && response.ok()),
      dialog.getByRole('button', {name: ui('paneActions.sessionRequest.allowYoloOnce')}).click(),
    ]);
    assert.deepEqual(decisions[0], {approve: true, claim_nonce: nonce, reviewed_details: true,
      reviewed_yolo: true, reviewed_folder: 'Planning', options_revision: 'reviewed'});
    await review({...common, id: 'grant', action: 'allow_yolo', preset: 'codex'});
    assert.equal(await dialog.locator('.session-request-description.warn').textContent(),
      ui('paneActions.sessionRequest.allowFutureYolo', {agent: 'requester'}));
    await Promise.all([
      tab.waitForResponse(response => response.url().endsWith('/grant/decision') && response.ok()),
      dialog.getByRole('button', {name: ui('paneActions.sessionRequest.allowAllFutureYolo')}).click(),
    ]);
    assert.deepEqual(decisions[1], {approve: true, claim_nonce: nonce, reviewed_details: true, reviewed_yolo: true});

    // The same dialog is reused for ordinary launches. Neither the warning nor the consent may carry over.
    await review({...common, id: 'ordinary', action: 'create', preset: 'codex', options_revision: 'standard'});
    assert.equal(await dialog.locator('.session-request-description.warn').count(), 0);
    await Promise.all([
      tab.waitForResponse(response => response.url().endsWith('/ordinary/decision') && response.ok()),
      dialog.getByRole('button', {name: ui('paneActions.sessionRequest.allow'), exact: true}).click(),
    ]);
    assert.deepEqual(decisions[2], {approve: true, claim_nonce: nonce, options_revision: 'standard'});
  }

  for (const phone of [false, true]) {
    test(`an attach without a human lease keeps input across reconnect and reload (${phone ? 'phone-line-text' : 'desktop-xterm'})`, async () => {
      // An older host without ACK in its listing accepts legacy input on each new attachment.
      await shell('old-input');
      const host = await install({capabilities: null, acknowledged: false, listing: row => { delete row.pty_capabilities; }});
      const tab = await newPage({viewport: {width: phone ? 390 : 1280, height: 800}, hasTouch: phone, isMobile: phone});
      const errors = errorsOf(tab);
      await gotoOk(tab, `${mesh.base}/`);
      await tab.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'old-input'));
      if (phone) await tab.getByRole('button', {name: ui('bar.sessions'), exact: true}).click();
      await tab.locator('#list .item[data-id="old-input"]').click();
      await tab.waitForFunction(CONNECTED, 'old-input');
      assert.equal((await tab.evaluate(() => localTerminalSockets.get(active.conn.terminal).url as string)).includes('input_ack=1'), false);

      for (const [round, marker] of ['oldone', 'oldtwo', 'oldthree'].entries()) {
        if (round === 1) {
          const previous = host.attachments.length;
          await tab.evaluate(() => localTerminalSockets.get(active.conn.terminal).close());
          for (let wait = 0; wait < 100 && host.attachments.length <= previous; wait += 1) await sleep(50);
          assert.ok(host.attachments.length > previous);
          await tab.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
        } else if (round === 2) {
          await tab.reload({waitUntil: 'domcontentloaded'});
          await tab.waitForFunction(CONNECTED, 'old-input');
        }
        // A limited host accepts immediate xterm keys on both form factors.
        await tab.waitForFunction(() => {
          const c = active?.conn;
          return active?.id === 'old-input' && localTerminalSockets.get(c?.terminal)?.readyState === WebSocket.OPEN
            && c.terminal.limited && !c.closed && !c.ended
            && !c.replayPending && !c.replaying && !c.draining;
        });
        await typeTerminal(tab, marker);
        assert.equal((await tab.evaluate(() => localTerminalSockets.get(active.conn.terminal).url as string)).includes('input_ack=1'), false);
        await tab.waitForFunction(TERMINAL_TEXT, marker);
      }

      const wire = host.wire();
      assert.ok(wire.every(([kind]) => kind === 'D'), JSON.stringify(wire));
      const joined = Buffer.concat(wire.map(([, payload]) => payload));
      for (const marker of ['oldone', 'oldtwo', 'oldthree']) assert.ok(joined.includes(marker));
      assert.deepEqual(host.violations, []);
      assert.deepEqual(errors, []);
    });
  }

  test('a current attach orders the advisory lease around input', async () => {
    await shell('leased-input');
    // Both capabilities are needed for a verified current attach; replay-deferred typing requires that bound.
    const host = await install({capabilities: ['human_input_lease_v1', 'conditional_input_v1'], acknowledged: true,
      listing: row => { row.pty_capabilities = ['human_input_lease_v1', 'acknowledged_input_v1', 'conditional_input_v1']; }});
    const tab = await newPage({viewport: {width: 1280, height: 800}});
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'leased-input'));
    await tab.locator('#list .item[data-id="leased-input"]').click();
    await tab.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await tab.waitForFunction(ACK_READY, 'leased-input');
    await tab.waitForFunction(BOUND);
    assert.ok((await tab.evaluate(() => localTerminalSockets.get(active.conn.terminal).url as string)).includes('input_ack=1'));
    await typeTerminal(tab, 'ordered');
    await tab.waitForFunction(TERMINAL_TEXT, 'ordered');
    // The lease is released once the input is acknowledged: the last frame is its release (the fake host's socket
    // is slower than the Python in-memory stream, so wait for it).
    const framesOf = () => host.attachments.at(-1)!.filter(([kind]) => 'HDI'.includes(kind))
      .map(([kind, payload]) => [kind, kind === 'H' ? JSON.parse(payload.toString('utf8')) : payload] as [string, any]);
    await waitFor('the lease release', 10000, () => { const last = framesOf().at(-1); return last?.[0] === 'H' && last[1].dirty === false; });
    const relevant = framesOf();
    const acquired = relevant.findIndex(([kind, payload]) => kind === 'H' && payload.dirty === true);
    assert.ok(acquired >= 0, JSON.stringify(relevant));
    assert.ok(relevant.at(-1)![0] === 'H' && relevant.at(-1)![1].dirty === false, JSON.stringify(relevant));
    const enclosed = relevant.slice(acquired + 1, -1);
    assert.ok(Buffer.concat(enclosed.filter(([kind]) => kind === 'I').map(([, payload]) => (payload as Buffer).subarray(4))).includes('ordered'));
    assert.ok(enclosed.length > 0 && enclosed.every(([kind]) => kind === 'I'), JSON.stringify(relevant));
    // Hold the real ACK confirmation and following replay frames on reload.
    // OPEN alone must not release the readiness gate or send the next text.
    await tab.addInitScript(() => {
      const state = window as any;
      state.__heldAckFrames = [];
      state.__ackReadyObserved = false;
      const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage')!;
      Object.defineProperty(WebSocket.prototype, 'onmessage', {
        configurable: true, get: descriptor.get,
        set: function(handler) {
          if (!new URL(this.url).pathname.endsWith('/leased-input') || typeof handler !== 'function')
            return descriptor.set!.call(this, handler);
          const socket = this;
          let holding = false, released = false;
          state.__releaseAckFrames = () => {
            released = true;
            holding = false;
            for (const event of state.__heldAckFrames.splice(0)) handler.call(socket, event);
          };
          descriptor.set!.call(this, (event: MessageEvent) => {
            let frame: {t?: string} | undefined;
            if (typeof event.data === 'string') { try { frame = JSON.parse(event.data); } catch {} }
            if (!released && (holding || frame?.t === 'input_capability')) {
              holding = true;
              state.__heldAckFrames.push(event);
              return;
            }
            handler.call(socket, event);
          });
        },
      });
    });
    await tab.reload({waitUntil: 'domcontentloaded'});
    await tab.waitForFunction(CONNECTED, 'leased-input');
    assert.ok((await tab.evaluate(() => localTerminalSockets.get(active.conn.terminal).url as string)).includes('input_ack=1'));
    await tab.waitForFunction(() => (window as any).__heldAckFrames.length > 0);
    let ready = false;
    const readiness = tab.waitForFunction(ACK_READY, 'leased-input').then(() => { ready = true; });
    // If an assertion fails, afterEach closes the context and rejects this wait.
    // Observe that rejection immediately; the successful path still awaits it.
    void readiness.catch(() => undefined);
    await tab.waitForFunction(() => (window as any).__ackReadyObserved === true);
    assert.equal(ready, false, 'an open stream without ACK confirmation cannot admit fixture input');
    assert.equal(host.attachments.at(-1)!.some(([kind]) => kind === 'I'), false);
    await tab.evaluate(() => (window as any).__releaseAckFrames());
    await readiness;
    await tab.waitForFunction(BOUND);
    const resumedAttachment = host.attachments.at(-1)!;
    const resumedFramesOf = () => resumedAttachment.filter(([kind]) => 'HI'.includes(kind))
      .map(([kind, payload]) => [kind, kind === 'H' ? JSON.parse(payload.toString('utf8')) : payload] as [string, any]);
    await typeTerminal(tab, 'again');
    await tab.waitForFunction(TERMINAL_TEXT, 'again');
    await waitFor('the resumed lease encloses input after reload', 10000, () => {
      const frames = resumedFramesOf();
      const acquired = frames.findIndex(([kind, payload]) => kind === 'H' && payload.dirty === true);
      const last = frames.at(-1);
      const enclosed = acquired < 0 ? [] : frames.slice(acquired + 1, -1);
      return acquired >= 0 && last?.[0] === 'H' && last[1].dirty === false && enclosed.length > 0 &&
        enclosed.every(([kind]) => kind === 'I') && Buffer.concat(enclosed.map(([, payload]) =>
          (payload as Buffer).subarray(4))).equals(Buffer.from('again\r'));
    });
    const resumedRelevant = resumedFramesOf();
    const resumedAcquired = resumedRelevant.findIndex(([kind, payload]) => kind === 'H' && payload.dirty === true);
    assert.ok(resumedAcquired >= 0, JSON.stringify(resumedRelevant));
    assert.ok(resumedRelevant.at(-1)![0] === 'H' && resumedRelevant.at(-1)![1].dirty === false,
      JSON.stringify(resumedRelevant));
    const resumedEnclosed = resumedRelevant.slice(resumedAcquired + 1, -1);
    assert.ok(resumedEnclosed.length > 0 && resumedEnclosed.every(([kind]) => kind === 'I'),
      JSON.stringify(resumedRelevant));
    assert.deepEqual(Buffer.concat(resumedEnclosed.map(([, payload]) => (payload as Buffer).subarray(4))),
      Buffer.from('again\r'));
    assert.equal(host.wire().some(([kind]) => kind === 'D'), false);
    assert.deepEqual(host.violations, []);
  });

  test('an unannounced ACK never sends legacy input or claims a lease', async () => {
    await shell('no-ack');
    // The listing positively selects the ACK protocol; the attachment then refuses it. A failed handshake must not
    // trigger a legacy re-attachment.
    const host = await install({capabilities: ['human_input_lease_v1'], acknowledged: false, expectInputAck: true,
      listing: row => { row.pty_capabilities = ['acknowledged_input_v1']; }});
    const tab = await newPage();
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'no-ack'));
    await tab.locator('#list .item[data-id="no-ack"]').click();
    await tab.waitForFunction(() => active?.inputAck?.state === 'halted');
    assert.ok((await tab.evaluate(() => localTerminalSockets.get(active.conn.terminal).url as string)).includes('input_ack=1'));
    await tab.evaluate(() => active.send('must-not-downgrade'));
    assert.equal(await tab.evaluate(() => active.inputAck.pendingBytes === 0 && !active.inputLease.dirty), true);
    assert.deepEqual(host.wire(), [], 'an unconfirmed ACK incarnation cannot affect input or leases');
    assert.equal(host.attachments.length, 1);
    for (const capabilities of [[], 'acknowledged_input_v1']) {
      // A listing refresh can replace the override between Playwright calls.
      // Exercise the refusal against exactly this listing in one browser turn.
      const refused = await tab.evaluate(value => {
        const terminal = active.conn.terminal;
        data.mesh.find((session: any) => session.id === 'no-ack').pty_capabilities = value;
        const opened = active.reconnectHaltedInput();
        return {opened, unchanged: active.conn.terminal === terminal,
          ack: localTerminalSockets.get(terminal).url.includes('input_ack=1')};
      }, capabilities);
      assert.deepEqual(refused, {opened: false, unchanged: true, ack: true});
      assert.equal(host.attachments.length, 1);
    }
    assert.deepEqual(host.violations, []);
  });

  test('a pane stop sends the captured incarnation', async () => {
    await shell('stop-bound');
    const tab = await newPage();
    const sent: unknown[] = [];
    tab.on('request', request => { if (request.url().includes('/api/kill/stop-bound')) sent.push(JSON.parse(request.postData() ?? 'null')); });
    tab.on('dialog', dialog => { void dialog.accept(); });
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.mesh?.some((s: any) => s.name === 'stop-bound'));
    const created = await tab.evaluate(() => data.mesh.find((s: any) => s.name === 'stop-bound').created);
    await tab.locator('#list .item[data-id="stop-bound"]').click();
    await tab.locator('.pane.active [data-act="more"]').click();
    await tab.getByRole('menuitem', {name: ui('paneActions.action.stop')}).click();
    await tab.waitForFunction(() => !data.mesh.some((s: any) => s.name === 'stop-bound'));
    assert.deepEqual(sent, [{created}]);
  });

  for (const phone of [false, true]) {
    test(`the pane action target and reload disposition in the real app (${phone ? 'emulated-phone' : 'desktop'})`, async () => {
      await shell('pane-action-a');
      await shell('pane-action-b');
      const width = phone ? 390 : 1440;
      const tab = await newPage({viewport: {width, height: 800}, hasTouch: phone, isMobile: phone});
      const errors = errorsOf(tab);
      await gotoOk(tab, `${mesh.base}/`);
      await tab.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'pane-action-a'));
      if (phone) await tab.getByRole('button', {name: ui('bar.sessions'), exact: true}).click();
      await tab.locator('#list .item[data-id="pane-action-a"]').click();
      await tab.waitForFunction(() => active?.id === 'pane-action-a');
      if (phone) assert.equal(await tab.locator('#line-text').isVisible(), true);
      // A plain shell has no mailbox button; an application-launched agent session does.
      assert.equal(await tab.getByRole('button', {name: ui('pane.mailboxAria')}).count(), 0);
      await tab.evaluate(() => {
        data.mesh.find((session: any) => session.id === 'pane-action-a').known_agent = 'codex';
        active.header();
      });
      assert.equal(await tab.getByRole('button', {name: ui('pane.mailboxAria')}).isVisible(), true);
      assert.equal(await tab.getByRole('button', {name: ui('pane.boardOpen')}).isVisible(), true);
      assert.equal(await tab.getByRole('button', {name: ui('pane.more'), exact: true}).isVisible(), true);

      // Test the real menu/controller and active-sensitive identity, then the independently captured composer whose
      // target survives selection.
      await tab.getByRole('button', {name: ui('pane.more'), exact: true}).click();
      await tab.waitForFunction(() => paneMenuHolds.size === 1);
      const menu = tab.getByRole('menu', {name: ui('pane.menu')});
      const menuBox = await menu.boundingBox();
      assert.ok(menuBox !== null);
      assert.ok(menuBox.width >= 280, 'Menu must not shrink to the icon toolbar width');
      assert.equal(await menu.evaluate(element => element.scrollWidth <= element.clientWidth), true);
      assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= width);
      assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= 800);
      await tab.evaluate(() => addPane('pane-action-b'));
      await tab.waitForFunction(() => active?.id === 'pane-action-b');
      assert.equal(await tab.evaluate(() => paneMenuHolds.size === 0), true);
      await tab.evaluate(() => setActive(panes.find(pane => pane.id === 'pane-action-a')));
      // The long-message dialog opens from the More menu (a phone also has the bottom input).
      await tab.locator('.pane.active [data-act="more"]').click();
      await tab.getByRole('menuitem', {name: ui('paneActions.action.compose')}).click();
      assert.equal(await tab.locator('#dlg-compose').isVisible(), true);
      await tab.locator('#compose-text').fill('message pour A');
      await tab.evaluate(() => {
        const delivered: {id: string; text: string; enter: boolean}[] = [];
        (window as any).__paneActionSent = delivered;
        paneInput.deliver = (binding: any, text: string, enter: boolean, settle: (result: unknown) => void) => {
          delivered.push({id: binding.target.id, text, enter});
          settle({kind: 'paste', frames: 1, wireBytes: text.length, reason: null});
          return {cancel() {}};
        };
        setActive(panes.find(pane => pane.id === 'pane-action-b'));
      });
      await tab.getByRole('button', {name: ui('compose.insert'), exact: true}).click();
      await tab.waitForFunction(() => !(document.querySelector('#dlg-compose') as HTMLDialogElement).open);
      assert.deepEqual(await tab.evaluate(() => (window as any).__paneActionSent), [{id: 'pane-action-a', text: 'message pour A', enter: false}]);

      // The update summary is the production DOM, not a copied model. A retained result forbids automatic reload and
      // requires a manual warning.
      await tab.evaluate(() => {
        lineRecovery = {target: {displayName: 'A'}, text: 'non envoyé', result: {kind: 'uncertain', frames: 1, wireBytes: 4, reason: 'send'}};
        renderLineStatus();
        checkClientVersion('new-test-version');
      });
      assert.equal(await tab.locator('#reload-status').isVisible(), true);
      assert.equal(await tab.evaluate(() => safeToReload() === false), true);
      assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const prompt: string[] = [];
      tab.once('dialog', dialog => { prompt.push(dialog.message()); void dialog.dismiss(); });
      await tab.locator('#update-bar').click();
      assert.ok(prompt.length > 0 && prompt[0]!.includes(ui('reload.confirmManual', {n: 1}).split('. ')[0]!));
      assert.equal(await tab.evaluate(() => lineRecovery !== null), true);
      assert.deepEqual(errors, []);
    });
  }

  test('an emulated phone: a media permission cancelled and reopened keeps the new owner', async () => {
    await shell('media-a');
    await shell('media-b');
    const tab = await newPage({viewport: {width: 390, height: 800}, hasTouch: true, isMobile: true});
    const errors = errorsOf(tab);
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'media-a'));
    await tab.getByRole('button', {name: ui('bar.sessions'), exact: true}).click();
    await tab.locator('#list .item[data-id="media-a"]').click();
    await tab.waitForFunction(CONNECTED, 'media-a');
    await tab.evaluate(() => {
      const requests: {constraints: unknown; resolve: (stream: unknown) => void}[] = [];
      (window as any).__mediaRequests = requests;
      Object.defineProperty(navigator, 'mediaDevices', {configurable: true, value: {
        getUserMedia(constraints: unknown) { return new Promise(resolve => requests.push({constraints, resolve})); },
      }});
      const old: any = {stopped: 0, getTracks() { return [{stop() { old.stopped += 1; }}]; }};
      (window as any).__oldStream = old;
    });

    async function startMicrophone(): Promise<void> {
      await tab.locator('.pane.active [data-act="more"]').click();
      await tab.getByRole('menuitem', {name: ui('paneActions.action.file')}).click();
      await tab.getByRole('menuitem', {name: ui('attach.mic')}).click();
      const state = await tab.evaluate(() => ({dialog: adlg.open, owner: capActive?.destination?.target?.id,
        mainHidden: $('#cap-main').hidden, captureHidden: $('#attach-capture').hidden, status: $('#cap-status').textContent,
        active: active?.id, connected: !!active?.conn}));
      assert.ok(!state.mainHidden, JSON.stringify(state));
      await tab.locator('#cap-main').click();
    }

    await startMicrophone();
    assert.equal(await tab.evaluate(() => (window as any).__mediaRequests.length === 1 && capActive.destination.target.id === 'media-a'), true);
    assert.equal(await tab.evaluate(() => reloadHolds().some(hold => hold.kind === 'media')), true);
    await tab.locator('#cap-cancel').click();
    assert.equal(await tab.evaluate(() => capActive === null && !adlg.open), true);
    await tab.evaluate(() => active.show('media-b'));
    await tab.waitForFunction(CONNECTED, 'media-b');
    await startMicrophone();
    await tab.evaluate(() => (window as any).__mediaRequests[0].resolve((window as any).__oldStream));
    await tab.waitForFunction(() => (window as any).__oldStream.stopped === 1);
    assert.equal(await tab.evaluate(() => capActive.destination.target.id === 'media-b' && (window as any).__mediaRequests.length === 2), true);
    await tab.locator('#cap-cancel').click();
    assert.deepEqual(errors, []);
  });

  test('an unfinished input lease stays with its session incarnation', async () => {
    await shell('lease-a');
    await shell('lease-b');
    const tab = await newPage();
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'lease-a'));
    await tab.locator('#list .item[data-id="lease-a"]').click();
    await tab.waitForFunction(CONNECTED, 'lease-a');
    await tab.waitForFunction(BOUND);
    await tab.evaluate(() => active.send('partial'));
    await tab.waitForFunction(() => active.inputAck.pendingBytes === 0 && active.inputLease.dirty);
    await tab.evaluate(() => active.show('lease-b'));
    await tab.waitForFunction(CONNECTED, 'lease-b');
    await tab.waitForFunction(BOUND);
    const state = await tab.evaluate(() => ({currentDirty: active.inputLease.dirty,
      retained: [...active.inputLeases.values()].map((lease: any) => lease.dirty), leases: active.inputLeases.size}));
    assert.deepEqual(state, {currentDirty: false, retained: [true, false], leases: 2});
    await tab.evaluate(() => active.send('safe'));
    await tab.waitForFunction(() => active.inputLease.dirty);
    await tab.evaluate(() => active.send('\r'));
    await tab.waitForFunction(() => active.inputAck.pendingBytes === 0 && !active.inputLease.dirty);
    assert.deepEqual(await tab.evaluate(() => [...active.inputLeases.values()].map((lease: any) => lease.dirty)), [true, false]);
  });

  test('a compact zoomed phone menu is scrollable without resizing the PTY', async () => {
    await shell('zoomed-menu-a');
    const tab = await newPage({viewport: {width: 390, height: 667}, hasTouch: true, isMobile: true});
    await gotoOk(tab, `${mesh.base}/`);
    await tab.waitForFunction(() => data?.mesh?.some((session: any) => session.id === 'zoomed-menu-a'));
    await tab.getByRole('button', {name: ui('bar.sessions'), exact: true}).click();
    await tab.locator('#list .item[data-id="zoomed-menu-a"]').click();
    await tab.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await tab.evaluate(() => { document.body.style.fontSize = '26px'; });
    await tab.waitForFunction(() => active.conn.autoRedraw === null && active.conn.initialFollow === null);
    await tab.waitForTimeout(150);
    await tab.evaluate(() => {
      const sizes: unknown[] = [];
      (window as any).__menuSizes = sizes;
      const ws = localTerminalSockets.get(active.conn.terminal), send = ws.send.bind(ws);
      ws.send = (value: string) => { try { const message = JSON.parse(value); if (message.t === 'r') sizes.push(message); } catch { /* not a control message */ } send(value); };
      (window as any).__rowsBeforeMenu = active.term.rows;
    });
    await tab.locator('.pane.active [data-act="more"]').click();
    const menu = tab.getByRole('menu', {name: ui('pane.menu')});
    const menuBox = await menu.boundingBox();
    assert.ok(menuBox !== null && menuBox.y >= 0 && menuBox.y + menuBox.height <= 667);
    for (const item of await menu.getByRole('menuitem').all()) {
      await item.scrollIntoViewIfNeeded();
      const row = await item.boundingBox();
      assert.ok(row !== null && row.y >= 0 && row.y + row.height <= 667, JSON.stringify(row));
    }
    await tab.waitForTimeout(150);
    const sizing = () => tab.evaluate(() => ({before: (window as any).__rowsBeforeMenu, after: active.term.rows, sent: (window as any).__menuSizes}));
    let measured = await sizing();
    assert.deepEqual(measured, {before: measured.before, after: measured.before, sent: []});
    await tab.keyboard.press('Escape');
    await tab.waitForTimeout(150);
    measured = await sizing();
    assert.deepEqual(measured, {before: measured.before, after: measured.before, sent: []});
  });
});
