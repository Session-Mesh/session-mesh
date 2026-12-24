// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Pinning a conversation: every agent the History index reads (claude, codex, pi, opencode, gemini, agy,
// copilot, vibe) can be pinned once Mesh knows a well-formed conversation id, and a closed pin opens that
// conversation's History card (h:<agent>:<id>), from which it is resumed. An id that could not be a
// conversation id, or a session without one, is refused. Run in headless Chromium against a throwaway server
// and PTY host; /api/sessions is answered by the real server with its session list replaced by the test's.
// Needs a Chromium: MESH_CHROMIUM=<path>; skipped without it (MESH_REQUIRE_BROWSER=1 makes the
// absence a failure).
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {after, afterEach, before, beforeEach, describe, test} from 'node:test';
import {chromium, devices, errors, type APIResponse, type Browser, type BrowserContext, type Page} from 'playwright-core';
import {startPinsMesh} from './helpers/pins-mesh.ts';
import {chromiumLaunchOptions, READY_TIMEOUT_MS} from './helpers/browser-launch.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const skip = !CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? 'MESH_CHROMIUM not set' : false;
// app.js script-scope names, used inside page functions (the page's policy refuses string eval).
declare function refresh(): Promise<void>;
declare function renderList(force?: boolean): void;
declare const data: {mesh: unknown[]};
declare const clientCatalogue: import('../static/client-presentation.ts').Catalogue | null;
declare function addPin(agent: string, id: string, label: string, guessed?: boolean, scope?: string): Promise<void> | void;
declare function removePin(agent: string, id: string, scope: string): Promise<void> | void;
declare function setPinScope(agent: string, id: string, scope: string): Promise<void> | void;
declare function pinnedSessions(): {agent: string; id: string; label: string; guessed?: true; scope: string}[];
declare const pinQueue: Promise<void>;
declare const pinsSyncTimer: number;
declare let pendingPinsRefresh: Promise<void> | null;
declare function syncPins(): Promise<void>;
declare function requestPins(body?: {op: string; agent?: string; id?: string; pin?: {agent: string; id: string; label: string}}): Promise<'applied' | 'stale'>;
declare function requestPinsAndReconcile(body: {op: string; pin: {agent: string; id: string; label: string}}): Promise<'applied' | 'stale'>;
declare function queuePinAction(action: () => Promise<unknown>): Promise<void>;
declare function pinsKey(): string;
declare function writeDevicePin(pin: Record<string, unknown>, remove?: boolean): void;
declare let pinsRequestGeneration: number;
declare let sharedPinsKnown: boolean;
declare let sharedPins: {agent: string; id: string; label: string; scope: string}[];
declare function storedDevicePins(): {agent: string; id: string; pendingDevicePin?: boolean;
  pendingUnshare?: string; confirmedUnshare?: boolean}[];
declare function histCardHtml(d: Record<string, unknown>, live: unknown): string;
declare function menuEntries(id: string): {label: string}[];
declare const restoringWorkspace: boolean;
declare const MeshI18n: {loaded: boolean};

// Translation can finish before the workspace script has been evaluated.
function pinBoardReady(): boolean {
  return typeof MeshI18n !== 'undefined' && MeshI18n.loaded &&
    typeof restoringWorkspace !== 'undefined' && !restoringWorkspace;
}

const UUID = '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22';
const OPENCODE_ID = 'ses_2f8a9c1d4e7bAbCdEfGh';
const CODEX_ID = '01a162e0-89bf-75d2-93db-abc74e04973f';
const IDS: Record<string, string> = {claude: UUID, codex: CODEX_ID, pi: UUID, opencode: OPENCODE_ID, gemini: UUID, agy: UUID, copilot: UUID, vibe: UUID};
const CWD = '/tmp/pin project';

type Spec = {id: string; type: string; session_id: string | null; identity_source?: string; cwd?: string};

let lab: Awaited<ReturnType<typeof startPinsMesh>>;
let browser: Browser;
const contexts: BrowserContext[] = [];
const pendingRouteReleases: (() => void)[] = [];
let sessions: Spec[] = [];

before(async () => {
  // A skipped describe does not skip this file-level hook: start nothing without a Chromium.
  if (skip) return;
  browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
});
beforeEach(async () => {
  if (skip) return;
  // Shared pins live on the server. Give each test case a fresh owner store while keeping
  // all browser profiles created by that case on the same server.
  lab = await startPinsMesh();
});
afterEach(async () => {
  try {
    for (const context of contexts.splice(0)) {
      // Remove routes without waiting for handlers that are stuck in route.fetch(), then close
      // the context to abort their requests. Playwright suppresses their resulting late errors.
      await Promise.all(context.pages().map(page => page.unrouteAll({behavior: 'ignoreErrors'})));
      await context.close().catch(() => undefined);
    }
  } finally {
    for (const release of pendingRouteReleases.splice(0)) release();
    await lab?.stop();
  }
});
after(async () => {
  await browser?.close();
});

async function waitForPinCatalogue(page: Page): Promise<void> {
  await page.waitForFunction(names => names.every(name => clientCatalogue?.get(name)?.history?.support === 'supported'),
    Object.keys(IDS), {timeout: READY_TIMEOUT_MS});
}

async function board(specs: Spec[], locale = 'en'): Promise<{page: Page; errors: string[]}> {
  sessions = specs;
  const context = await browser.newContext({locale, viewport: {width: 1400, height: 900}});
  contexts.push(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('**/api/sessions*', async route => {
    const real = await route.fetch();
    const body = await real.json() as {mesh: unknown[]};
    body.mesh = sessions.map(spec => ({
      id: spec.id, kind: 'mesh', name: spec.id, cwd: spec.cwd ?? CWD, cmd: spec.type, created: 1, state: 'idle',
      agent: {type: spec.type, session_id: spec.session_id, status: 'idle',
        ...(spec.identity_source ? {identity_source: spec.identity_source} : {})},
    }));
    await route.fulfill({response: real, json: body}).catch(error => {
      // Navigation may finish the request while route.fetch() is in flight.
      // The response has already been handled in that case; no retry is valid.
      if (!String(error).includes('Route is already handled')) throw error;
    });
  });
  // Sign in without booting a first copy of the app and its background
  // requests. Only the board under test should navigate this page.
  const login = await context.request.post(`${lab.base}/login`, {form: {token: lab.token}});
  assert.ok(login.ok(), `pin fixture login returned ${login.status()}`);
  await page.goto(`${lab.base}/`);
  await page.waitForFunction(pinBoardReady, undefined, {timeout: READY_TIMEOUT_MS});
  await waitForPinCatalogue(page);
  if (specs.length) await page.locator(`#list .item[data-id="${specs[0]!.id}"]`).waitFor({timeout: READY_TIMEOUT_MS});
  return {page, errors};
}

// The conversation is closed: the server lists nothing live that carries it.
async function closeAll(page: Page): Promise<void> {
  sessions = [];
  await page.evaluate(() => refresh());
  await page.waitForFunction(() => data.mesh.length === 0, undefined, {timeout: READY_TIMEOUT_MS});
  await page.evaluate(() => renderList(true));   // an explicit redraw: a focused item defers the passive one
}

async function waitForDevicePin(page: Page, agent: string, id: string): Promise<void> {
  await page.waitForFunction(([expectedAgent, expectedId]) => pinnedSessions().some(pin =>
    pin.agent === expectedAgent && pin.id === expectedId && pin.scope === 'device'), [agent, id], {timeout: READY_TIMEOUT_MS});
}

async function menuLabels(page: Page, id: string): Promise<string[]> {
  return page.evaluate(sessionId => menuEntries(sessionId).map(entry => entry.label), id);
}

// A handler may finish before the test starts waiting. Forward its fetch rejection to the
// waiter as well as the handler, including when a later step delays attaching the waiter.
function captureRouteResult<T>() {
  const {promise, resolve} = Promise.withResolvers<T>();
  void promise.catch(() => undefined);
  return {
    promise,
    record(result: Promise<T>) {
      resolve(result);
      return result;
    },
  };
}

async function waitForRouteCapture<T>(capture: Promise<T>, description: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      capture,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), READY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function fulfillRoute(fulfill: () => Promise<unknown>): Promise<boolean> {
  try {
    await fulfill();
    return false;
  } catch (error) {
    if (!(error instanceof Error) || !/^(?:route\.fulfill: )?Route is already handled!?$/.test(error.message)) throw error;
    return true;
  }
}

describe('pins of every History agent', {skip}, () => {
  test('an already-handled route is ignored with Playwright callsite prefix', async () => {
    assert.equal(await fulfillRoute(() => Promise.reject(new Error('route.fulfill: Route is already handled!'))), true);
  });

  test('a delayed route handler ignores fulfillment after the browser continued its request', async () => {
    const {page} = await board([]);
    let release!: () => void, resolveHandler!: (alreadyHandled: boolean) => void;
    let rejectHandler!: (error: unknown) => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const handled = new Promise<boolean>((resolve, reject) => { resolveHandler = resolve; rejectHandler = reject; });
    await page.route('**/api/pins', route => {
      const continued = route.continue();
      // Model asynchronous route diagnostics that outlive the handler and response.
      void continued.then(async () => {
        await held;
        resolveHandler(await fulfillRoute(() => route.fulfill({status: 503})));
      }).catch(rejectHandler);
      return continued;
    });
    try {
      await page.evaluate(async () => { await fetch('/api/pins'); });
      release();
      assert.equal(await handled, true, 'the delayed work cannot fulfill after the browser continued the request');
    } finally {
      release();
      await page.unrouteAll({behavior: 'wait'}).catch(() => undefined);
    }
  });

  test('teardown does not wait for an in-flight route handler', async () => {
    const {page} = await board([]);
    let started!: () => void;
    const handling = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    pendingRouteReleases.push(release);
    await page.route('**/api/pins', () => {
      started();
      return held;
    });
    void page.evaluate(() => fetch('/api/pins').catch(() => undefined)).catch(() => undefined);
    await waitForRouteCapture(handling, 'the held pins route handler');
  });

  for (const [type, id] of Object.entries(IDS)) {
    test(`a ${type} session with a conversation id is pinnable, and a closed pin opens its History card`, async () => {
      const {page, errors} = await board([{id: 's', type, session_id: id, identity_source: 'history_cwd'}]);
      await page.locator('#list .item[data-id="s"]').click({button: 'right'});
      await page.getByRole('menuitem', {name: 'This device only', exact: true}).click();
      await waitForDevicePin(page, type, id);
      assert.deepEqual(await page.evaluate(() => pinnedSessions()), [{agent: type, id, label: 's', guessed: true, scope: 'device'}],
        'a pin from an id guessed out of the folder history is marked as guessed');
      assert.equal(await page.locator('.pinned-sessions .item').getAttribute('data-id'), 's', 'running: opens the terminal');
      await closeAll(page);
      const row = page.locator('.pinned-sessions .item');
      assert.equal(await row.getAttribute('data-id'), `h:${type}:${id}`);
      assert.equal((await row.locator('.meta').innerText()).trim(), 'Guessed from the folder · check the card');
      assert.equal(await page.locator('.pinned-sessions .pin-scope').getAttribute('aria-pressed'), 'false');
      const detailPath = `/api/history/${type}/${encodeURIComponent(id)}`;
      const historyRequests: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname.startsWith('/api/history/'))
          historyRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
      });
      await page.route(`**${detailPath}`, route => route.fulfill({json: {
        agent: type, id, cwd: CWD, title: `Closed ${type} conversation`, tin: 0, tcr: 0, tcw: 0,
        resumable: true, deletable: true,
      }}));
      const detail = page.locator('.detail .card.hist').filter({has: page.getByRole('heading', {name: `Closed ${type} conversation`, exact: true})});
      await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === detailPath && response.request().method() === 'GET',
          {timeout: READY_TIMEOUT_MS}),
        row.click(),
      ]);
      await detail.waitFor({timeout: READY_TIMEOUT_MS});
      const card = await detail.innerHTML();
      assert.match(card, /derived from the newest conversation in the folder/, 'the card says the pin was guessed');
      assert.match(card, /data-hact="resume"/, 'resuming stays an explicit click on the card');
      assert.deepEqual(historyRequests, [`GET ${detailPath}`], 'opening a guessed pin fetches its card without resuming it');
      await page.reload();
      await page.waitForFunction(pinBoardReady);
      assert.equal(await page.locator('.pinned-sessions .name').innerText(), 's', 'survives a reload');
      await page.getByRole('button', {name: 'Unpin s'}).click();
      await row.waitFor({state: 'detached'});
      assert.equal(await page.evaluate(() => pinnedSessions().length), 0);
      assert.deepEqual(errors, []);
    });
  }

  test('a pin from an id the agent reported or was launched with is not marked as guessed', async () => {
    const {page} = await board([{id: 's', type: 'claude', session_id: UUID, identity_source: 'claude_hook'}]);
    await page.locator('#list .item[data-id="s"]').click({button: 'right'});
    await page.getByRole('menuitem', {name: 'This device only', exact: true}).click();
    await waitForDevicePin(page, 'claude', UUID);
    assert.deepEqual(await page.evaluate(() => pinnedSessions()), [{agent: 'claude', id: UUID, label: 's', scope: 'device'}]);
    await closeAll(page);
    assert.equal((await page.locator('.pinned-sessions .item .meta').innerText()).trim(), 'Open the card · availability to be checked');
  });

  test('a session without a conversation id, or with one that could not be an id, is refused', async () => {
    const {page} = await board([
      {id: 'gem-none', type: 'gemini', session_id: null},
      {id: 'cop-bad', type: 'copilot', session_id: '--yolo-not-an-id', identity_source: 'copilot_hooks'},
      {id: 'oc-short', type: 'opencode', session_id: 'ses_1', identity_source: 'opencode_hook'},
      {id: 'vibe-space', type: 'vibe', session_id: 'a b c d e f g h', identity_source: 'argv_resume'},
    ]);
    for (const id of ['gem-none', 'cop-bad', 'oc-short', 'vibe-space']) {
      assert.ok(!(await menuLabels(page, id)).includes('This device only'), `${id} must not offer a pin`);
    }
    await page.evaluate(() => addPin('copilot', '--yolo', 'x'));   // the guard, not only the menu
    await page.evaluate(() => addPin('shell', 'aaaaaaaa-bbbb', 'x'));
    assert.equal(await page.evaluate(() => pinnedSessions().length), 0);
  });

  test('stored pins retain valid client addresses while malformed conversation ids are rejected', async () => {
    const {page} = await board([]);
    await page.evaluate(({uuid, oc}) => localStorage.setItem('mesh.pinnedSessions', JSON.stringify([
      {agent: 'copilot', id: uuid, label: 'old copilot', cwd: '/tmp'}, {agent: 'opencode', id: oc, label: 'old opencode', cwd: '/tmp'},
      {agent: 'unknown', id: uuid, label: 'u'}, {agent: 'gemini', id: '--x', label: 'bad'}])), {uuid: UUID, oc: OPENCODE_ID});
    await page.evaluate(() => syncPins());
    assert.deepEqual((await page.evaluate(() => pinnedSessions())).map(p => p.label), ['old copilot', 'old opencode', 'u']);
    assert.deepEqual((await page.evaluate(() => pinnedSessions())).map(p => p.scope), ['device', 'device', 'device']);
    await page.evaluate(() => renderList(true));
    const detailPath = `/api/history/unknown/${UUID}`;
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === detailPath && response.request().method() === 'GET'),
      page.locator(`.pinned-sessions .item[data-id="h:unknown:${UUID}"]`).click(),
    ]);
    assert.equal(response.status(), 400, 'the real server still refuses an unsupported client');
    assert.equal(await page.locator('.detail [data-hact="resume"], .detail [data-hact="delete"]').count(), 0);
    assert.equal((await page.evaluate(() => pinnedSessions())).length, 3, 'a read refusal never erases saved addresses');
  });

  test('a pin stored as {agent, id} by another transport adapter is kept, shown with its id', async () => {
    const {page} = await board([]);
    await page.evaluate(uuid => localStorage.setItem('mesh.pinnedSessions', JSON.stringify([{agent: 'claude', id: uuid}])), UUID);
    assert.deepEqual(await page.evaluate(() => pinnedSessions()), [{agent: 'claude', id: UUID, label: UUID, scope: 'device'}]);
  });

  test('an older pins read cannot restore a shared pin after unpin settles', async () => {
    const {page} = await board([]);
    await page.evaluate(() => { clearInterval(pinsSyncTimer); return pendingPinsRefresh ?? pinQueue; });
    // board() waits for workspace restoration, while the initial pins refresh is fire-and-forget.
    // Let that empty snapshot settle before adding a server pin so it cannot become the newest read.
    await page.evaluate(() => syncPins());
    const pin = {agent: 'pi', id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', label: 'stale read'};
    const samePin = ({agent, id}: {agent: string; id: string}) => ({agent, id});
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
    let release!: () => void;
    let reading: Promise<unknown> | undefined;
    let snapshotCaptured = false;
    try {
      await page.evaluate(() => requestPins());
      await page.evaluate(() => renderList(true));
      assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(p => p.agent === agent && p.id === id), samePin(pin)),
        [{...pin, scope: 'shared'}]);
      await page.evaluate(() => {
        const originalTimeout = window.setTimeout;
        window.setTimeout = (handler, ms, ...args) => originalTimeout(handler, ms === 10_000 ? 60_000 : ms, ...args);
      });

      let captured!: () => void, rejectCapture!: (error: unknown) => void;
      const snapshot = new Promise<void>((resolve, reject) => { captured = resolve; rejectCapture = reject; });
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/api/pins', async route => {
        if (route.request().method() !== 'GET') return route.continue();
        try {
          const response = await route.fetch();
          captured(); // this GET has the pre-unpin server snapshot
          snapshotCaptured = true;
          await held;
          await fulfillRoute(() => route.fulfill({response}));
        } catch (error) {
          rejectCapture(error);
          throw error;
        }
      });
      reading = page.evaluate(() => requestPins());
      await waitForRouteCapture(snapshot, 'the held pins snapshot');
      await page.evaluate(([agent, id]) => removePin(agent!, id!, 'shared'), [pin.agent, pin.id]);
      await page.evaluate(() => pinQueue);
      assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(p => p.agent === agent && p.id === id), samePin(pin)), []);
      assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('mesh.pinnedSessions') || '[]')), []);
      release();
      await reading;
    } finally {
      release?.();
      if (!snapshotCaptured) await page.close().catch(() => undefined);
      await reading?.catch(() => undefined);
      await page.unroute('**/api/pins').catch(() => undefined);
      await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
    }
    assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(p => p.agent === agent && p.id === id), samePin(pin)), []);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins.filter((p: {agent: string; id: string}) =>
      p.agent === pin.agent && p.id === pin.id), []);
  });

  test('a delayed pins read in another tab cannot restore a shared pin after unpin settles', async () => {
    const {page} = await board([]);
    await page.evaluate(() => syncPins());
    const other = await page.context().newPage();
    await other.goto(lab.base);
    await waitForPinCatalogue(other);
    await other.waitForFunction(pinBoardReady);
    await other.evaluate(() => syncPins());
    const pin = {agent: 'pi', id: 'd52aab9e-0863-47bb-b659-106fe5f74db2', label: 'cross-tab stale read'};
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
    await Promise.all([page, other].map(current => current.evaluate(() => requestPins())));

    let release!: () => void;
    const snapshot = captureRouteResult<APIResponse>();
    const held = new Promise<void>(resolve => { release = resolve; });
    let holdFirstGet = true;
    await other.route('**/api/pins', async route => {
      if (route.request().method() !== 'GET' || !holdFirstGet) return route.continue();
      holdFirstGet = false;
      const response = await snapshot.record(route.fetch());
      await held;
      await fulfillRoute(() => route.fulfill({response}));
    });
    await other.evaluate(() => {
      const originalTimeout = window.setTimeout;
      window.setTimeout = (handler, ms, ...args) => originalTimeout(handler, ms === 10_000 ? 60_000 : ms, ...args);
    });
    let staleReadSettled = false;
    const reading = other.evaluate(() => requestPins()).finally(() => { staleReadSettled = true; });
    try {
      const response = await waitForRouteCapture(snapshot.promise, 'held pin snapshot');
      const {pins: stalePins} = await response.json() as {pins: {agent: string; id: string}[]};
      assert.ok(stalePins.some(candidate => candidate.agent === pin.agent && candidate.id === pin.id),
        'the held GET captured the shared pin before unpin');
      const generation = await other.evaluate(() => pinsRequestGeneration);
      await page.evaluate(([agent, id]) => removePin(agent!, id!, 'shared'), [pin.agent, pin.id]);
      await page.evaluate(() => pinQueue);
      await other.waitForFunction(previous => pinsRequestGeneration > previous, generation);
      assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(p => p.agent === agent && p.id === id), pin), []);
      assert.equal(staleReadSettled, false, 'the pre-unpin GET remains held while the other tab invalidates it');
      release();
      await reading;
      assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(p => p.agent === agent && p.id === id), pin), [],
        'the held stale response is ignored before the queued refresh settles');
      await other.evaluate(() => syncPins());
      assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(p => p.agent === agent && p.id === id), pin), []);
    } finally {
      release();
      await reading.catch(() => undefined);
      await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
    }
    assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(p => p.agent === agent && p.id === id), pin), []);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins.filter((p: {agent: string; id: string}) =>
      p.agent === pin.agent && p.id === pin.id), []);
  });

  for (const transition of ['demotion', 'promotion']) {
    test(`a stale ${transition} reply reconciles before local pin state settles`, async () => {
      const {page} = await board([]);
      await page.evaluate(() => syncPins());
      const other = await page.context().newPage();
      await other.goto(lab.base);
      await waitForPinCatalogue(other);
      await other.waitForFunction(pinBoardReady);
      await other.evaluate(() => syncPins());
      const pin = {agent: 'pi', id: transition === 'demotion'
        ? 'e12aab9e-0863-47bb-b659-106fe5f74db2' : 'e22aab9e-0863-47bb-b659-106fe5f74db2', label: transition};
      if (transition === 'demotion') {
        await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
        await Promise.all([page, other].map(current => current.evaluate(() => requestPins())));
      } else {
        await page.evaluate(row => addPin(row.agent, row.id, row.label, false, 'device'), pin);
        await other.evaluate(() => renderList(true));
      }

      let releasePost!: () => void;
      let releaseGet!: () => void;
      const postCaptured = captureRouteResult<APIResponse>();
      const getCaptured = captureRouteResult<APIResponse>();
      const heldPost = new Promise<void>(resolve => { releasePost = resolve; });
      const heldGet = new Promise<void>(resolve => { releaseGet = resolve; });
      const operation = transition === 'demotion' ? 'unpin' : 'pin';
      let holdGet = true;
      await page.route('**/api/pins', async route => {
        if (route.request().method() === 'POST' && JSON.parse(route.request().postData()!).op === operation) {
          const response = await postCaptured.record(route.fetch());
          await heldPost;
          await fulfillRoute(() => route.fulfill({response}));
        } else if (route.request().method() === 'GET' && holdGet) {
          holdGet = false;
          const response = await getCaptured.record(route.fetch());
          await heldGet;
          await fulfillRoute(() => route.fulfill({response}));
        } else await route.continue();
      });
      try {
        await page.evaluate(([agent, id, scope]) => { void setPinScope(agent!, id!, scope!); },
          [pin.agent, pin.id, transition === 'demotion' ? 'device' : 'shared']);
        await waitForRouteCapture(postCaptured.promise, `stale ${transition} POST`);
        const previousGeneration = await page.evaluate(() => pinsRequestGeneration);
        const otherPin = {agent: 'codex', id: 'e32aab9e-0863-47bb-b659-106fe5f74db2', label: 'other tab change'};
        await other.evaluate(row => addPin(row.agent, row.id, row.label, false, 'shared'), otherPin);
        await other.evaluate(() => pinQueue);
        await page.waitForFunction(previous => pinsRequestGeneration > previous, previousGeneration);
        releasePost();
        // The stale write response must trigger an authoritative read before this resolves.
        await waitForRouteCapture(getCaptured.promise, `stale ${transition} reconciliation GET`);
        const local = await page.evaluate(id => JSON.parse(localStorage.getItem('mesh.pinnedSessions') || '[]')
          .find((row: {id: string}) => row.id === id), pin.id);
        assert.ok(local, 'the device copy is retained until the shared snapshot is reconciled');
        if (transition === 'demotion') assert.equal(local.scope, 'device', 'the local copy remains while another authoritative read may settle it');
        releaseGet();
        await page.evaluate(() => pinQueue);
        assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
          [{...pin, scope: transition === 'demotion' ? 'device' : 'shared'}]);
        const settledLocal = await page.evaluate(id => JSON.parse(localStorage.getItem('mesh.pinnedSessions') || '[]')
          .find((row: {id: string}) => row.id === id), pin.id);
        if (transition === 'demotion') assert.equal(settledLocal.pendingUnshare, undefined);
        else assert.equal(settledLocal, undefined, 'promotion removes the device copy only after shared state is installed');
      } finally {
        releasePost();
        releaseGet();
        await page.evaluate(() => pinQueue).catch(() => undefined);
        await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
        await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: 'codex',
          id: 'e32aab9e-0863-47bb-b659-106fe5f74db2'}});
      }
    });
  }

  test('an authoritative read that omits a pending unshare shows the device pin', async () => {
    const {page} = await board([]);
    // board() waits for workspace restoration, not the initial fire-and-forget pins read. Settle
    // that snapshot before mutating the server so an older empty response cannot win afterward.
    await page.evaluate(() => syncPins());
    const pin = {agent: 'pi', id: 'e52aab9e-0863-47bb-b659-106fe5f74db2', label: 'confirmed device pin'};
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
    await page.evaluate(() => requestPins());
    await page.evaluate(() => clearInterval(pinsSyncTimer));
    assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
      [{...pin, scope: 'shared'}], 'the shared pin is synchronized before starting the device-only switch');

    let releasePost!: () => void;
    const postReceived = captureRouteResult<APIResponse>();
    const heldPost = new Promise<void>(resolve => { releasePost = resolve; });
    await page.route('**/api/pins', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await postReceived.record(route.fetch());
      await heldPost;
      await fulfillRoute(() => route.fulfill({response}));
    });
    try {
      await page.evaluate(([agent, id]) => { void setPinScope(agent!, id!, 'device'); }, [pin.agent, pin.id]);
      await waitForRouteCapture(postReceived.promise, 'scope-switch unpin');
      await page.evaluate(() => requestPins());
      const pendingUnshare = await page.evaluate(({agent, id}) =>
        JSON.parse(localStorage.getItem('mesh.pinnedSessions') || '[]').find((row: {agent: string; id: string}) =>
          row.agent === agent && row.id === id)?.pendingUnshare, pin);
      assert.equal(typeof pendingUnshare, 'string');
      assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
        [{...pin, scope: 'device'}]);
    } finally {
      releasePost();
      await page.evaluate(() => pinQueue);
      await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
    }
  });

  test('a confirmed cross-tab unpin stays removed through failed reads, until a newer pin succeeds', async () => {
    const {page} = await board([]);
    const other = await page.context().newPage();
    await other.goto(lab.base);
    await waitForPinCatalogue(other);
    await other.waitForFunction(pinBoardReady);
    // This case starts from confirmed writes. An unrelated periodic GET can make
    // requestPins return stale before it publishes a confirmed cross-tab revision.
    await Promise.all([page, other].map(current => current.evaluate(async () => {
      clearInterval(pinsSyncTimer);
      while (pendingPinsRefresh) await pendingPinsRefresh;
      await pinQueue;
    })));
    const pin = {agent: 'pi', id: 'e62aab9e-0863-47bb-b659-106fe5f74db2', label: 'confirmed removal'};
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
    await Promise.all([page, other].map(current => current.evaluate(() => syncPins())));
    await other.evaluate(row => {
      writeDevicePin({...row, pendingUnshare: 'staged-copy', pendingUnshareKeep: true});
      renderList(true);
    }, pin);
    let failedReads = 0;
    await other.route('**/api/pins', async route => {
      if (route.request().method() === 'GET') {
        if (!(await fulfillRoute(() => route.fulfill({status: 503})))) failedReads++;
      } else await route.continue();
    });

    assert.equal(await page.evaluate(({agent, id}) => requestPins({op: 'unpin', agent, id}), pin), 'applied');
    // A generation also advances on an unconfirmed revision or a GET. Wait for
    // the stored confirmation and the recipient's removal of its shared copy.
    await other.waitForFunction(({agent, id}) => storedDevicePins().some(row =>
      row.agent === agent && row.id === id && row.pendingUnshare === 'staged-copy' && row.confirmedUnshare === true)
      && !sharedPins.some(row => row.agent === agent && row.id === id), pin);
    await other.evaluate(() => syncPins());
    assert.ok(failedReads > 0, 'the confirmed removal is observed despite an actual failed refresh');
    assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
      [{...pin, scope: 'device'}], 'the confirmed removal tombstone suppresses the failed refresh fallback');

    await other.reload();
    await other.waitForFunction(pinBoardReady);
    const beforeReloadRead = failedReads;
    await other.evaluate(async () => {
      clearInterval(pinsSyncTimer);
      await syncPins();
      while (pendingPinsRefresh) await pendingPinsRefresh;
    });
    assert.ok(failedReads > beforeReloadRead, 'the reloaded tab really receives a failed refresh');
    assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
      [{...pin, scope: 'device'}], 'the confirmed removal survives reload while refresh is unavailable');

    const beforeNewPinRead = failedReads;
    assert.equal(await page.evaluate(row => requestPins({op: 'pin', pin: row}), {...pin, label: 'newer pin intent'}), 'applied');
    await other.waitForFunction(({agent, id}) => storedDevicePins().some(row =>
      row.agent === agent && row.id === id && row.pendingUnshare === 'staged-copy' && row.confirmedUnshare !== true), pin);
    await other.evaluate(() => syncPins());
    assert.ok(failedReads > beforeNewPinRead, 'the newer confirmation also survives an actual failed refresh');
    assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
      [{...pin, scope: 'shared'}], 'a later confirmed pin clears the removal tombstone despite its failed refresh');
    await other.unrouteAll({behavior: 'wait'});
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
  });

  test('a refused unpin invalidates other tabs without hiding the shared pin', async () => {
    const {page} = await board([]);
    await page.evaluate(() => syncPins());
    const other = await page.context().newPage();
    await other.goto(lab.base);
    await waitForPinCatalogue(other);
    await other.waitForFunction(pinBoardReady);
    await other.evaluate(() => syncPins());
    const pin = {agent: 'pi', id: 'e42aab9e-0863-47bb-b659-106fe5f74db2', label: 'refused cross-tab unpin'};
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
    await Promise.all([page, other].map(current => current.evaluate(() => requestPins())));

    let release!: () => void;
    const snapshot = captureRouteResult<APIResponse>();
    const held = new Promise<void>(resolve => { release = resolve; });
    await other.route('**/api/pins', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await snapshot.record(route.fetch());
      await held;
      await fulfillRoute(() => route.fulfill({response}));
    });
    try {
      await page.route('**/api/pins', async route => {
        if (route.request().method() === 'POST') await fulfillRoute(() => route.fulfill({status: 503}));
        else await route.continue();
      });
      await page.evaluate(([agent, id]) => removePin(agent!, id!, 'shared'), [pin.agent, pin.id]);
      await page.evaluate(() => pinQueue);
      await waitForRouteCapture(snapshot.promise, 'held pin snapshot');
      assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
        [{...pin, scope: 'shared'}]);
    } finally { release(); }
    await other.evaluate(() => syncPins());
    assert.deepEqual(await other.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
      [{...pin, scope: 'shared'}]);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [pin]);
    await page.unroute('**/api/pins');
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
  });

  test('the French interface says it in French', async () => {
    const {page} = await board([{id: 'gem', type: 'gemini', session_id: UUID, identity_source: 'gemini_hook'}], 'fr');
    await page.locator('#list .item[data-id="gem"]').click({button: 'right'});
    await page.getByRole('menuitem', {name: 'Cet appareil uniquement'}).click();
    await closeAll(page);
    assert.equal((await page.locator('.pinned-sessions .meta').innerText()).trim(), 'Ouvrir la fiche · disponibilité à vérifier');
    assert.equal(await page.getByRole('button', {name: /Partager .* entre les appareils/}).getAttribute('aria-pressed'), 'false');
  });

  test('device-only adds verify a previously known shared snapshot before settling', async () => {
    const {page} = await board([{id: 'stale-device', type: 'pi', session_id: UUID, identity_source: 'pi_hook'}]);
    await page.evaluate(() => { sharedPins = []; sharedPinsKnown = true; });
    const shared = {agent: 'pi', id: UUID, label: 'new shared pin'};
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin: shared}});
    await page.evaluate(([agent, id]) => addPin(agent!, id!, 'device choice', false, 'device'), [shared.agent, shared.id]);
    await page.waitForFunction(() => pinnedSessions().some(pin => pin.agent === 'pi' && pin.id === '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22' && pin.scope === 'device'), undefined, {timeout: READY_TIMEOUT_MS});
    assert.deepEqual(await page.evaluate(() => pinnedSessions().map(({agent, id, scope}) => ({agent, id, scope}))),
      [{agent: 'pi', id: UUID, scope: 'device'}]);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [],
      'the newly observed shared copy is removed before the local copy settles');
  });

  test('another tab preserves a device intent while its unpin is in flight', async () => {
    const {page} = await board([]);
    const tab = await page.context().newPage();
    await tab.goto(lab.base);
    await waitForPinCatalogue(tab);
    const intentId = 'dddddddd-eeee-ffff-aaaa-bbbbbbbbbbbb';
    const shared = {agent: 'pi', id: intentId, label: 'in flight'};
    await Promise.all([page, tab].map(current => current.evaluate(() => localStorage.removeItem(pinsKey()))));
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: shared.agent, id: shared.id}});
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin: shared}});
    await Promise.all([page, tab].map(current => current.evaluate(() => syncPins())));
    // Reproduce a tab with an old empty snapshot: it stages the device intent,
    // refreshes, and starts the unpin when the current server state shows shared.
    await page.evaluate(() => { sharedPins = []; sharedPinsKnown = false; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/pins', async route => {
      if (route.request().method() === 'POST') { await gate; const response = await route.fetch(); return fulfillRoute(() => route.fulfill({response})); }
      await route.continue();
    });
    const seen = waitForRouteCapture(page.waitForRequest(request => new URL(request.url()).pathname === '/api/pins'
      && request.method() === 'POST', {timeout: READY_TIMEOUT_MS}), 'device-only unpin POST');
    const action = page.evaluate(id => addPin('pi', id!, 'device intent', false, 'device'), intentId);
    try {
      await seen;
      await tab.evaluate(() => requestPins());
      assert.equal(await tab.evaluate(id => storedDevicePins().some(pin => pin.id === id && pin.pendingDevicePin && pin.pendingDeviceAttempt && !pin.pendingDeviceAttemptFailed), intentId), true,
        'the observing tab must preserve the owner tab’s active local intent');
      assert.deepEqual(await tab.evaluate(() => pinnedSessions().map(pin => pin.scope)), ['shared']);
    } finally { release(); }
    await action;
    await page.waitForFunction(() => pinnedSessions().some(pin => pin.scope === 'device'), undefined, {timeout: READY_TIMEOUT_MS});
    assert.deepEqual(await page.evaluate(() => pinnedSessions().map(pin => pin.scope)), ['device']);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, []);
  });

  test('a queued device-only Unpin stays local after another tab removes the pin', async () => {
    const {page} = await board([]);
    const tab = await page.context().newPage();
    await tab.goto(`${lab.base}/`);
    await waitForPinCatalogue(tab);
    await page.evaluate(id => addPin('pi', id, 'private label', true, 'device'), UUID);
    const writes: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/pins' && request.method() === 'POST') writes.push(request.postData()!);
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/pins', async route => { await held; await route.continue(); });
    try {
      const reading = page.waitForRequest(request => new URL(request.url()).pathname === '/api/pins');
      await page.evaluate(() => { void syncPins(); });
      await reading;
      await page.getByRole('button', {name: 'Unpin private label'}).click();
      await tab.evaluate(() => localStorage.removeItem('mesh.pinnedSessions'));
    } finally { release(); }
    await page.evaluate(() => pinQueue);
    assert.deepEqual(writes, []);
    assert.deepEqual(await page.evaluate(() => pinnedSessions()), []);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, []);
  });

  test('a colliding shared pin preserves the legacy device label and guessed marker until promotion', async () => {
    const {page} = await board([]);
    const remote = {agent: 'pi', id: UUID, label: 'shared title'};
    const local = {...remote, label: 'private label', guessed: true, cwd: '/private'};
    await page.evaluate(row => localStorage.setItem('mesh.pinnedSessions', JSON.stringify([row])), local);
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin: remote}});
    await page.reload();
    await page.waitForFunction(pinBoardReady);
    await page.evaluate(() => syncPins());
    const row = page.locator('.pinned-sessions .pin-row');
    assert.equal(await row.locator('.name').innerText(), local.label);
    assert.match(await row.locator('.meta').innerText(), /Guessed from the folder/);
    assert.equal(await row.locator('.pin-scope').getAttribute('aria-pressed'), 'false');
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [remote]);
    await row.locator('[data-pin-scope="shared"]').click();
    await row.locator('[data-pin-scope="device"]').waitFor();
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins,
      [{...remote, label: local.label, guessed: true}]);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('mesh.pinnedSessions')!)), []);
    await row.locator('[data-unpin-agent]').click();
    await row.waitFor({state: 'detached'});
  });

  for (const operation of ['GET', 'unpin']) {
    test(`an old ${operation} reply in a second tab cannot confirm a refused switch to device-only`, async () => {
      const {page} = await board([]);
      const tab = await page.context().newPage();
      await tab.goto(lab.base);
      await waitForPinCatalogue(tab);
      await tab.evaluate(() => syncPins());
      const pin = {agent: 'pi', id: UUID, label: 'testing scope', guessed: true};
      if (operation === 'unpin') {
        await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
        await tab.evaluate(() => syncPins());
      }
      let release!: () => void;
      const snapshot = captureRouteResult<APIResponse>();
      const held = new Promise<void>(resolve => { release = resolve; });
      await tab.route('**/api/pins', async route => {
        if (route.request().method() !== (operation === 'GET' ? 'GET' : 'POST')) return route.continue();
        const response = await snapshot.record(route.fetch());
        await held;
        await fulfillRoute(() => route.fulfill({response}));
      });
      const reading = operation === 'GET' ? tab.evaluate(() => syncPins())
        : tab.locator('[data-pin-scope="device"]').click().then(() => tab.evaluate(() => pinQueue));
      const row = page.locator('.pinned-sessions .pin-row');
      try {
        const response = await waitForRouteCapture(snapshot.promise, 'held pin snapshot');
        assert.deepEqual((await response.json()).pins, []);
        await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
        await page.evaluate(() => syncPins());
        await page.route('**/api/pins', async route => {
          if (route.request().method() === 'POST') await fulfillRoute(() => route.fulfill({status: 503}));
          else await route.continue();
        });
        await row.locator('[data-pin-scope="device"]').click();
        await page.evaluate(() => pinQueue);
      } finally { release(); }
      await reading;
      await tab.unroute('**/api/pins');
      for (const current of [page, tab]) {
        await current.waitForFunction(() => pinnedSessions()[0]?.scope === 'shared');
        assert.equal(await current.locator('.pinned-sessions .pin-scope').getAttribute('aria-pressed'), 'true');
        assert.equal(await current.evaluate(() => pinnedSessions()[0]?.scope), 'shared');
      }
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [pin]);
      await page.unroute('**/api/pins');
      await row.locator('[data-pin-scope="device"]').click();
      await row.locator('[data-pin-scope="shared"]').waitFor();
      // The first tab can redraw before the second receives its storage event.
      try {
        await waitForDevicePin(tab, pin.agent, pin.id);
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
        const scope = await Promise.race([
          tab.evaluate(({agent, id}) => {
            const found = pinnedSessions().find(p => p.agent === agent && p.id === id);
            if (!found) return 'missing';
            return found.scope === 'shared' || found.scope === 'device' ? found.scope : 'unknown';
          }, {agent: pin.agent, id: pin.id}).catch(() => 'unknown'),
          new Promise<string>(resolve => setTimeout(() => resolve('unknown'), 1000).unref()),
        ]);
        assert.fail(`Second tab timed out waiting for device pin (scope=${scope})`);
      }
      assert.deepEqual(await tab.evaluate(() => pinnedSessions()), [{...pin, scope: 'device'}]);
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, []);
    });
  }

  for (const outcome of ['switch replies first', 'removal replies first', 'removal refused', 'removal reply lost', 'later switch']) {
    test(`explicit removal in a second tab supersedes a staged switch: ${outcome}`, async () => {
      const {page} = await board([]);
      const pin = {agent: 'pi', id: UUID, label: 'scope race', guessed: true};
      await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
      const tab = await page.context().newPage();
      await tab.goto(lab.base);
      await waitForPinCatalogue(tab);
      await Promise.all([page, tab].map(p => p.evaluate(() => syncPins())));
      // The timer is useful in normal tabs but can race the controlled, held replies below.
      await Promise.all([page, tab].map(p => p.evaluate(() => clearInterval(pinsSyncTimer))));
      // The first native unpin has committed before the second tab acts.
      async function holdPost(p: Page, result: string) {
        const received = captureRouteResult<APIResponse | null>();
        const reply = Promise.withResolvers<void>();
        await p.route('**/api/pins', async route => {
          if (route.request().method() !== 'POST') return route.continue();
          const response = await received.record(result === 'removal refused' ? Promise.resolve(null) : route.fetch());
          await reply.promise;
          if (!response) await fulfillRoute(() => route.fulfill({status: 503}));
          else if (result === 'removal reply lost') await route.abort();
          else await fulfillRoute(() => route.fulfill({response}));
        });
        return {received: received.promise, reply: reply.resolve};
      }
      const demotion = await holdPost(page, 'success');
      const removal = await holdPost(tab, outcome);
      try {
        await page.locator('[data-pin-scope="device"]').click();
        await waitForRouteCapture(demotion.received, 'scope-switch unpin');
        if (outcome === 'switch replies first' || outcome === 'removal refused' || outcome === 'removal reply lost' || outcome === 'later switch') {
          demotion.reply();
          await page.evaluate(() => pinQueue);
          await tab.waitForFunction(({agent, id}) => pinnedSessions().some(pin => pin.agent === agent && pin.id === id
            && pin.scope === 'device'), pin, {timeout: READY_TIMEOUT_MS});
          await tab.getByRole('button', {name: 'Unpin scope race'}).click();
          await tab.waitForFunction(({agent, id}) => !pinnedSessions().some(pin => pin.agent === agent && pin.id === id), pin,
            {timeout: READY_TIMEOUT_MS});
          if (outcome === 'later switch') {
            await page.unroute('**/api/pins');
            await page.evaluate(({agent, id, label, guessed}) => addPin(agent, id, label, guessed, 'device'), pin);
            await waitForDevicePin(page, pin.agent, pin.id);
          }
        } else {
          await tab.getByRole('button', {name: 'Unpin scope race'}).click();
          await waitForRouteCapture(removal.received, 'second-tab removal');
          if (outcome === 'removal replies first') {
            removal.reply();
            await tab.evaluate(() => pinQueue);
          }
          demotion.reply();
          await page.evaluate(() => pinQueue);
          removal.reply();
          await tab.evaluate(() => pinQueue);
        }
      } finally {
        demotion.reply(); removal.reply();
        await Promise.all([page, tab].map(p => p.evaluate(() => pinQueue).catch(() => undefined)));
        await Promise.all([page, tab].map(p => p.unroute('**/api/pins').catch(() => undefined)));
      }
      const expected = outcome === 'later switch' ? [{...pin, scope: 'device'}] : [];
      for (const current of [page, tab]) {
        await current.evaluate(() => syncPins());
        assert.deepEqual(await current.evaluate(() => pinnedSessions()), expected);
        assert.equal(await current.locator('.pinned-sessions .pin-row').count(), expected.length);
      }
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, []);
    });
  }

  test('retrying a switch after losing its reply preserves the staged device pin', async () => {
    const {page} = await board([]);
    const pin = {agent: 'pi', id: UUID, label: 'retained label', guessed: true};
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
    await page.evaluate(() => syncPins());
    const demote = page.locator('[data-pin-scope="device"]');
    await page.route('**/api/pins', async route => {
      if (route.request().method() === 'POST') {
        await route.fetch();
        await route.abort();
      } else await route.continue();
    });
    await demote.click();
    await page.evaluate(() => pinQueue);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, []);
    await page.reload();
    await page.waitForFunction(pinBoardReady);
    await page.evaluate(() => syncPins());
    assert.equal(await page.locator('.pinned-sessions .pin-scope').getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await page.evaluate(() => pinnedSessions()), [{...pin, scope: 'device'}]);
  });

  test('a refused legacy generation write reports the storage failure before promotion', async () => {
    const {page} = await board([]);
    const posts: string[] = [];
    page.on('request', req => {
      if (new URL(req.url()).pathname === '/api/pins' && req.method() === 'POST') posts.push(req.url());
    });
    await page.evaluate(async id => {
      localStorage.setItem(pinsKey(), JSON.stringify([{agent: 'pi', id, label: 'legacy'}]));
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === pinsKey()) throw new Error('quota');
        original.call(this, key, value);
      };
      try { await setPinScope('pi', id, 'shared'); }
      finally { Storage.prototype.setItem = original; }
    }, UUID);
    assert.equal(await page.locator('#flash').textContent(), 'Could not save the pin change');
    assert.deepEqual(posts, []);
  });

  test('promotion preserves a newer device-only attempt on the same local generation', async () => {
    const {page} = await board([]);
    const pin = {agent: 'pi', id: UUID, label: 'same pin'};
    await page.evaluate(row => addPin(row.agent, row.id, row.label, false, 'device'), pin);
    await waitForDevicePin(page, pin.agent, pin.id);
    await page.route('**/api/pins', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      await page.evaluate(row => writeDevicePin({...row, pendingUnshare: 'later-choice', pendingUnshareKeep: true}), pin);
      await fulfillRoute(() => route.fulfill({response}));
    });
    await page.evaluate(row => setPinScope(row.agent, row.id, 'shared'), pin);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem(pinsKey())!)[0]?.pendingUnshare), 'later-choice');
  });

  test('a delayed promotion does not delete a replacement device pin from another tab', async () => {
    const {page} = await board([]);
    const tab = await page.context().newPage();
    await tab.goto(lab.base);
    await waitForPinCatalogue(tab);
    await tab.waitForFunction(pinBoardReady);
    await tab.evaluate(() => { clearInterval(pinsSyncTimer); return pendingPinsRefresh ?? pinQueue; });
    const pin = {agent: 'pi', id: 'cccccccc-dddd-eeee-ffff-aaaaaaaaaaaa', label: 'same incarnation data', guessed: true};
    await page.evaluate(row => addPin(row.agent, row.id, row.label, row.guessed, 'device'), pin);
    await waitForDevicePin(page, pin.agent, pin.id);
    await page.evaluate(() => syncPins());
    await tab.evaluate(() => syncPins());

    const received = captureRouteResult<APIResponse>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/pins', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await received.record(route.fetch()); // commit the promotion, but delay its reply
      await release.promise;
      await fulfillRoute(() => route.fulfill({response}));
    });
    try {
      await page.evaluate(([agent, id]) => { void setPinScope(agent!, id!, 'shared'); }, ['pi', pin.id]);
      await waitForRouteCapture(received.promise, 'held promotion reply');
      await tab.evaluate(async ([agent, id]) => {
        await removePin(agent!, id!, 'device');
        await addPin(agent!, id!, 'same incarnation data', true, 'device');
      }, ['pi', pin.id]);
      release.resolve();
      await page.evaluate(() => pinQueue);
      await tab.evaluate(() => pinQueue);
    } finally { release.resolve(); }

    await waitForDevicePin(tab, pin.agent, pin.id);
    assert.deepEqual(await tab.evaluate(() => pinnedSessions()), [{...pin, scope: 'device'}]);
    assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [],
      'the replacement device-only choice removes the shared copy observed during verification');
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
  });

  test('timed out shared pin reads and writes release queued device pin actions', async () => {
    const {page} = await board([]);
    await page.evaluate(() => syncPins()); // let the startup refresh finish before installing the stalled transport
    const ids = {shared: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', first: CODEX_ID, second: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
    const result = await page.evaluate(async ids => {
      const originalFetch = window.fetch;
      const originalTimeout = window.setTimeout;
      const methods: string[] = [];
      const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('pin action timed out')), ms))]);
      window.setTimeout = (handler, ms, ...args) => originalTimeout(handler, ms === 10_000 ? 40 : ms, ...args);
      window.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
        if (url.pathname !== '/api/pins') return originalFetch(input, init);
        const method = init?.method ?? 'GET';
        methods.push(`${method}:${Boolean(init?.signal)}`);
        if (method === 'POST') {
          const signal = init?.signal;
          return new Response(new ReadableStream({start(controller) {
            signal?.addEventListener('abort', () => controller.error(signal.reason), {once: true});
          }})); // headers arrive, but JSON parsing waits for the timeout to abort the body
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        }); // the GET never sends headers
      };
      try {
        const post = addPin('pi', ids.shared, 'stalled shared', false, 'shared');
        const afterPost = addPin('codex', ids.first, 'after POST timeout', false, 'device');
        await within(afterPost, 1500);
        await within(post, 1500);
        const refresh = syncPins();
        const afterGet = addPin('claude', ids.second, 'after GET timeout', false, 'device');
        await within(afterGet, 1500);
        await within(refresh!, 1500);
        return {methods, pins: pinnedSessions().map(({agent, id, scope}) => ({agent, id, scope})),
          pending: storedDevicePins().filter(pin => pin.pendingDevicePin).map(({agent, id}) => ({agent, id}))};
      } finally {
        window.fetch = originalFetch;
        window.setTimeout = originalTimeout;
      }
    }, ids);
    assert.deepEqual(result.methods, ['POST:true', 'GET:true', 'GET:true', 'GET:true']);
    assert.deepEqual(result.pins, [], 'timed-out verification leaves choices visibly unresolved');
    assert.deepEqual(result.pending, [
      {agent: 'claude', id: ids.second},
      {agent: 'codex', id: ids.first},
    ]);
  });

  for (const action of ['retry', 'unpin']) {
    test(`a refused switch to device-only remains shared after reload until ${action}`, async () => {
      const {page} = await board([]);
      const shared = {agent: 'pi', id: UUID, label: 'testing scope'};
      const legacy = {agent: 'codex', id: CODEX_ID, label: 'private label', guessed: true, cwd: '/private'};
      await page.evaluate(pin => localStorage.setItem('mesh.pinnedSessions', JSON.stringify([pin])), legacy);
      await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin: shared}});
      await page.evaluate(() => syncPins());
      const row = page.locator('.pinned-sessions .pin-row').filter({hasText: shared.label});
      const demote = row.locator('[data-pin-scope="device"]');
      await page.route('**/api/pins', async route => {
        if (route.request().method() === 'POST') await fulfillRoute(() => route.fulfill({status: 503}));
        else await route.continue();
      });
      await demote.click();
      await page.waitForFunction(() => document.querySelector('#flash')?.textContent === 'Could not save the pin change');
      assert.equal(await row.locator('.pin-scope').getAttribute('aria-pressed'), 'true');
      await page.reload();
      await page.waitForFunction(pinBoardReady);
      await page.evaluate(() => syncPins());
      assert.equal(await row.locator('.pin-scope').getAttribute('aria-pressed'), 'true');
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [shared]);
      await page.unroute('**/api/pins');
      if (action === 'retry') {
        await demote.click();
        await row.locator('[data-pin-scope="shared"]').waitFor();
        assert.ok(await page.evaluate(() => pinnedSessions().some(p => p.scope === 'device' && p.label === 'testing scope')));
      } else {
        await row.locator('[data-unpin-agent]').click();
        await row.waitFor({state: 'detached'});
        assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('mesh.pinnedSessions')!)), [legacy]);
      }
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, []);
    });
  }

  test('renaming a shared pin preserves a pre-upgrade local pin and its privacy', async () => {
    const {page} = await board([{id: 'renamed', type: 'codex', session_id: CODEX_ID, identity_source: 'codex_hook'}]);
    const old = {agent: 'pi', id: UUID, label: 'private label', guessed: true, cwd: '/private'};
    await page.evaluate(row => localStorage.setItem('mesh.pinnedSessions', JSON.stringify([row])), old);
    await page.locator('#list .loose .item[data-id="renamed"]').click({button: 'right'});
    await page.getByRole('menuitem', {name: 'Pin on all devices', exact: true}).click();
    await page.locator('[data-pin-scope="device"]').waitFor();
    await page.route('**/api/organize', async route => {
      await fulfillRoute(() => route.fulfill({json: {sessions: {renamed: {label: 'new label'}}}}));
    });
    const pinnedRow = page.locator('.pinned-sessions .pin-open[data-id="renamed"]');
    await pinnedRow.locator('.name').dblclick();
    const editor = pinnedRow.locator('input.rename');
    await editor.fill('new');
    await editor.press('Space');
    await editor.pressSequentially('label');
    assert.equal(await editor.inputValue(), 'new label', 'Space types into the editor instead of picking up the pin');
    await editor.press('Enter');
    await page.waitForFunction(() => pinnedSessions().some(p => p.scope === 'shared' && p.label === 'new label'));
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('mesh.pinnedSessions')!)), [old]);
    const remote = await page.evaluate(async () => (await fetch('/api/pins')).json());
    assert.deepEqual(remote.pins, [{agent: 'codex', id: CODEX_ID, label: 'new label'}]);
    await page.locator('[data-unpin-agent="codex"]').click();
    await page.waitForFunction(() => pinnedSessions().every(p => p.scope === 'device'));
  });

  test('a pin added while a rename is in flight receives the rename label', async () => {
    const {page} = await board([{id: 'renamed-during-pin', type: 'codex', session_id: CODEX_ID, identity_source: 'codex_hook'}]);
    let captured!: () => void, release!: () => void;
    const requestReceived = new Promise<void>(resolve => { captured = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/organize', async route => {
      captured();
      await held;
      await fulfillRoute(() => route.fulfill({json: {sessions: {'renamed-during-pin': {label: 'renamed while pinning'}}}}));
    });
    try {
      await page.locator('#list .loose .item[data-id="renamed-during-pin"] .name').dblclick();
      await page.locator('#list input.rename').fill('renamed while pinning');
      await page.locator('#list input.rename').press('Enter');
      await waitForRouteCapture(requestReceived, 'held rename request');
      await page.evaluate(id => addPin('codex', id, 'old title', false, 'shared'), CODEX_ID);
      await page.evaluate(() => pinQueue);
      release();
      await page.waitForFunction(() => pinnedSessions().some(p => p.scope === 'shared' && p.label === 'renamed while pinning'));
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins,
        [{agent: 'codex', id: CODEX_ID, label: 'renamed while pinning'}]);
    } finally {
      release();
      await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: 'codex', id: CODEX_ID}});
    }
  });

  test('shared pins sync between two browser profiles while device-only pins stay local', async () => {
    const specs = [
      {id: 'shared', type: 'claude', session_id: UUID, identity_source: 'claude_hook'},
      {id: 'device', type: 'codex', session_id: CODEX_ID, identity_source: 'codex_hook'},
    ];
    const {page: first} = await board(specs);
    const {page: second} = await board(specs);
    await first.locator('#list .item[data-id="shared"]').click({button: 'right'});
    await first.getByRole('menuitem', {name: 'Pin on all devices', exact: true}).click();
    await first.evaluate(() => pinQueue);
    await second.bringToFront();
    await second.waitForFunction(() => pinnedSessions().some(p => p.id === '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22'), undefined, {timeout: 10000});
    assert.equal(await second.locator('.pinned-sessions .pin-scope').first().getAttribute('aria-pressed'), 'true');
    await second.getByRole('button', {name: 'Unpin shared', exact: true}).click();
    await second.evaluate(() => pinQueue);
    await first.bringToFront();
    await first.waitForFunction(() => !pinnedSessions().some(p => p.id === '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22'), undefined, {timeout: 10000});

    await first.locator('#list .item[data-id="device"]').click({button: 'right'});
    await first.getByRole('menuitem', {name: 'This device only', exact: true}).click();
    await waitForDevicePin(first, 'codex', CODEX_ID);
    await first.reload();
    // Device storage is readable before the workspace and shared pin queue settle.
    await first.waitForFunction(pinBoardReady, undefined, {timeout: READY_TIMEOUT_MS});
    await first.evaluate(() => syncPins());
    await waitForDevicePin(first, 'codex', CODEX_ID);
    await second.evaluate(() => syncPins());
    assert.equal(await second.locator('.pinned-sessions .name').count(), 0);
    await second.context().setOffline(true);
    const [share] = await Promise.all([
      first.waitForResponse(response => new URL(response.url()).pathname === '/api/pins'
        && response.request().method() === 'POST'),
      first.locator('[data-pin-scope="shared"]').click(),
    ]);
    assert.ok(share.ok(), 'sharing the restored device pin succeeds');
    await first.waitForFunction(id => pinnedSessions().some(p =>
      p.agent === 'codex' && p.id === id && p.scope === 'shared'), CODEX_ID);
    await second.context().setOffline(false);
    await second.locator('[data-pin-scope="device"]').waitFor({timeout: 10000});
    await first.locator('[data-pin-scope="device"]').click();
    await first.evaluate(() => pinQueue);
    await second.bringToFront();
    await second.locator('.pinned-sessions').waitFor({state: 'detached', timeout: 10000});
    assert.equal(await first.evaluate(() => pinnedSessions()[0]?.scope), 'device');
  });

  test('four pins shared from the desktop appear in the mobile Sessions drawer without AbortSignal.timeout', async () => {
    const specs = ['claude', 'codex', 'pi', 'opencode'].map(agent => ({
      id: `share-${agent}`, type: agent, session_id: IDS[agent]!,
    }));
    const {page: desktop} = await board(specs);
    for (const spec of specs) {
      await desktop.locator(`#list .item[data-id="${spec.id}"]`).click({button: 'right'});
      await desktop.getByRole('menuitem', {name: 'This device only', exact: true}).click();
      const row = desktop.locator(`.pin-row[data-pin-key="${spec.type}:${spec.session_id}"]`);
      const name = `Share ${spec.id} across devices`;
      await row.getByRole('button', {name, exact: true, pressed: false}).click();
      await row.getByRole('button', {name, exact: true, pressed: true}).waitFor();
    }

    const expected = [...specs].reverse().map(spec => ({agent: spec.type, id: spec.session_id, label: spec.id}));
    const stored = JSON.parse(await readFile(path.join(lab.side.where.confDir, 'pinned-sessions.json'), 'utf8'));
    assert.deepEqual(stored, expected);

    const context = await browser.newContext({...devices['iPhone 13'], locale: 'en'});
    contexts.push(context);
    await context.addInitScript(() => { Reflect.deleteProperty(AbortSignal, 'timeout'); });
    const phone = await context.newPage();
    const [response] = await Promise.all([
      phone.waitForResponse(response => new URL(response.url()).pathname === '/api/pins'
        && response.request().method() === 'GET', {timeout: READY_TIMEOUT_MS}),
      phone.goto(`${lab.base}/login?token=${encodeURIComponent(lab.token)}`),
    ]);
    assert.equal(response.status(), 200);
    await phone.waitForFunction(pinBoardReady, undefined, {timeout: READY_TIMEOUT_MS});
    assert.equal(await phone.evaluate(() => typeof AbortSignal.timeout), 'undefined');
    await phone.getByRole('navigation', {name: 'Mobile navigation'}).getByRole('button', {name: 'Sessions'}).tap();
    const pins = phone.locator('#list .pinned-sessions');
    await pins.waitFor({timeout: READY_TIMEOUT_MS});
    assert.deepEqual(await pins.locator('.pin-row .name').allTextContents(), expected.map(pin => pin.label));
    for (const spec of specs) {
      const row = pins.locator(`.pin-row[data-pin-key="${spec.type}:${spec.session_id}"]`);
      assert.equal(await row.isVisible(), true);
      assert.equal(await row.getByRole('button', {name: `Share ${spec.id} across devices`, exact: true, pressed: true}).isVisible(), true);
    }
  });
});

for (const outcome of ['refused', 'lost reply'] as const)
  test(`a staged device-only choice resolves safely after an unpin POST with a ${outcome}`, {skip}, async () => {
    const {page} = await board([]);
    await page.evaluate(() => syncPins()); // drain the initial background read before the controlled failure
    const shared = {agent: 'pi', id: UUID, label: 'Existing shared pin'};
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin: shared}});
    let failGets = true;
    let mutationPosts = 0;
    let postSeen!: () => void;
    const mutationSeen = new Promise<void>(resolve => { postSeen = resolve; });
    const serverStateReady = captureRouteResult<APIResponse | null>();
    let releasePost!: () => void;
    const postGate = new Promise<void>(resolve => { releasePost = resolve; });
    await page.route('**/api/pins', async route => {
      const method = route.request().method();
      if (method === 'GET' && failGets) {
        await fulfillRoute(() => route.fulfill({status: 503, body: 'temporarily unavailable'}));
      } else if (method === 'POST') {
        mutationPosts++;
        postSeen();
        await serverStateReady.record(outcome === 'lost reply' ? route.fetch() : Promise.resolve(null));
        await postGate;
        await fulfillRoute(() => route.fulfill({status: 503, body: outcome === 'refused' ? 'temporarily unavailable' : 'reply lost'}));
      } else await route.continue();
    });
    await page.evaluate(() => { sharedPins = []; sharedPinsKnown = false; });
    await page.evaluate(async () => { try { await requestPins(); } catch {} });
    await page.evaluate(id => addPin('pi', id, 'Device choice', false, 'device'), UUID);
    assert.deepEqual(await page.evaluate(() => storedDevicePins().map(({agent, id, pendingDevicePin}) => ({agent, id, pendingDevicePin}))),
      [{agent: 'pi', id: UUID, pendingDevicePin: true}], 'the chosen scope is retained as an unresolved intent');
    assert.deepEqual(await page.evaluate(() => pinnedSessions()), [], 'an unresolved intent must not claim device-only scope');

    failGets = false;
    await page.evaluate(() => requestPins());
    try {
      await waitForRouteCapture(mutationSeen, 'staged unpin request');
      await waitForRouteCapture(serverStateReady.promise, 'staged unpin server result');
      await page.evaluate(() => requestPins()); // this GET races the unresolved POST
      assert.equal(await page.evaluate(() => storedDevicePins().some(pin => pin.pendingDevicePin)), true,
        'a concurrent read cannot settle the local intent while its unpin POST is still in flight');
    } finally { releasePost(); }
    if (outcome === 'refused') {
      await page.waitForFunction(() => storedDevicePins().length === 0
        && pinnedSessions().some(pin => pin.agent === 'pi' && pin.id === '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22'
          && pin.scope === 'shared'), undefined, {timeout: READY_TIMEOUT_MS});
      assert.equal(await page.locator('#flash').textContent(), 'Could not save the pin change',
        'the failed choice is reported after the confirming read');
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [shared],
        'a refused unpin keeps the shared pin');
    } else {
      await page.waitForFunction(() => pinnedSessions().some(pin => pin.agent === 'pi' && pin.id === '5d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22'
        && pin.scope === 'device'), undefined, {timeout: READY_TIMEOUT_MS});
      assert.deepEqual((await (await page.request.get(`${lab.base}/api/pins`)).json()).pins, [],
        'a lost reply is resolved from the server state without replaying the POST');
    }
    assert.equal(mutationPosts, 1, 'reconciliation performs no blind POST retry');
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: 'pi', id: UUID}});
  });

test('promotion removes its exact device copy and keeps focus on the scope control', {skip}, async () => {
  const {page} = await board([]);
  await page.evaluate(() => syncPins());
  const pin = {agent: 'pi', id: UUID, label: 'Promote this pin'};
  await page.evaluate(row => addPin(row.agent, row.id, row.label, false, 'device'), pin);
  await page.evaluate(row => writeDevicePin({...row, pendingUnshare: 'previous-device-choice', pendingUnshareKeep: true}), pin);
  const scope = page.locator(`[data-pin-scope-agent="pi"][data-pin-scope-id="${UUID}"]`);
  await scope.focus();
  await scope.click();
  await page.waitForFunction(id => pinnedSessions().some(row => row.agent === 'pi' && row.id === id && row.scope === 'shared'), UUID,
    {timeout: READY_TIMEOUT_MS});
  assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem('mesh.pinnedSessions') || '[]')
    .some((row: {agent: string; id: string}) => row.agent === 'pi' && row.id === id), UUID), false,
  'promotion removes the exact backing device row');
  assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-pin-scope-agent="pi"]')), true,
    'the focused scope button remains focused after the pin row redraw');
  await page.reload();
  await page.waitForFunction(id => pinnedSessions().some(row => row.agent === 'pi' && row.id === id && row.scope === 'shared'), UUID,
    {timeout: READY_TIMEOUT_MS});
  assert.equal(await page.locator('.pinned-sessions .pin-row').count(), 1, 'reload does not resurrect a duplicate local pin');
  await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
});

test('a valid shared snapshot survives local confirmed-unpin cleanup failure', {skip}, async () => {
  const {page} = await board([]);
  await page.evaluate(() => syncPins());
  const pin = {agent: 'pi', id: '7d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22', label: 'Snapshot pin'};
  await page.request.post(`${lab.base}/api/pins`, {data: {op: 'pin', pin}});
  await page.evaluate(row => writeDevicePin({...row, pendingUnshare: 'confirmed', pendingUnshareKeep: true, confirmedUnshare: true}), pin);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Object.defineProperty(window, '__originalStorageSetItem', {value: original, configurable: true});
    Storage.prototype.setItem = function(this: Storage, key: string, value: string) {
      if (key === pinsKey()) throw new Error('device storage unavailable');
      return original.call(this, key, value);
    };
  });
  try {
    assert.equal(await page.evaluate(() => requestPins()), 'applied');
    assert.equal(await page.locator('.pinned-sessions .pin-scope').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(({agent, id}) => sharedPins.some(row => row.agent === agent && row.id === id), pin), true,
      'the validated server snapshot is installed despite failed local cleanup');
    assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
      [{...pin, scope: 'shared'}]);
  } finally {
    await page.evaluate(() => {
      Storage.prototype.setItem = (window as unknown as {__originalStorageSetItem: Storage['setItem']}).__originalStorageSetItem;
      delete (window as unknown as {__originalStorageSetItem?: Storage['setItem']}).__originalStorageSetItem;
    });
    await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
  }
});

test('stale pin reconciliation is bounded, releases the queue, and recovers on a later read', {skip}, async () => {
  const {page} = await board([]);
  // Isolate the route-controlled reads from a periodic refresh already in flight.
  await page.evaluate(() => { clearInterval(pinsSyncTimer); return pendingPinsRefresh ?? pinQueue; });
  await page.evaluate(() => pendingPinsRefresh ?? pinQueue);
  await page.evaluate(() => syncPins());
  await page.evaluate(() => pendingPinsRefresh ?? pinQueue);
  const pin = {agent: 'pi', id: '8d3a1c52-0c3e-4f7e-9b61-3a7d8c0f1e22', label: 'Bounded reconcile'};
  let posts = 0, gets = 0;
  const routeHandlers: Promise<void>[] = [];
  await page.route('**/api/pins', route => {
    const handler = (async () => {
      if (route.request().method() === 'POST') posts++;
      else gets++;
      const response = await route.fetch();
      await page.evaluate(() => { pinsRequestGeneration++; });
      await fulfillRoute(() => route.fulfill({response}));
    })();
    routeHandlers.push(handler);
    return handler;
  });
  await page.evaluate(row => queuePinAction(() => requestPinsAndReconcile({op: 'pin', pin: row})), pin);
  assert.equal(posts, 1, 'the mutation is never blindly replayed');
  assert.equal(gets, 3, 'only three stale authoritative reads are attempted');
  assert.equal(await page.locator('#flash').textContent(), 'Could not save the pin change', 'exhaustion is visible');
  await page.evaluate(() => queuePinAction(async () => { document.body.dataset.pinQueueReleased = 'yes'; }));
  assert.equal(await page.locator('body').getAttribute('data-pin-queue-released'), 'yes', 'the pin queue can process later actions');
  await page.unroute('**/api/pins');
  await Promise.all(routeHandlers);
  await page.evaluate(() => syncPins());
  await page.evaluate(() => pendingPinsRefresh ?? pinQueue);
  assert.deepEqual(await page.evaluate(({agent, id}) => pinnedSessions().filter(row => row.agent === agent && row.id === id), pin),
    [{...pin, scope: 'shared'}], 'a normal later read recovers the server-accepted pin');
  await page.request.post(`${lab.base}/api/pins`, {data: {op: 'unpin', agent: pin.agent, id: pin.id}});
});
