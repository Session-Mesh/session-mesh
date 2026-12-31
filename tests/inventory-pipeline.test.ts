// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The real inventory seam of static/app.js, without a browser: refresh() goes through the
// single-flight poller (static/sessions-progress.js) to the loader, and an answer is applied by
// applyInventorySnapshot against the real pane target registry (static/pane-actions.js).
// A failure, a refusal or an invalid listing is never an observed empty inventory: it applies
// nothing, runs no effect and retires no pane target. Timers never fire here: only refresh()
// starts a request.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import vm from 'node:vm';

const REPO = path.resolve(import.meta.dirname, '..');
const read = (name: string) => fs.readFileSync(path.join(REPO, 'static', name), 'utf8');
const APP = read('app.js');

function region(from: string, to: string): string {
  const start = APP.indexOf(from);
  const end = APP.indexOf(to, start);
  assert.ok(start > 0 && end > start, `app.js region from ${JSON.stringify(from)}`);
  return APP.slice(start, end);
}

type Outcome = {kind: string; value?: unknown; status?: number | null};
type Loader = (signal: AbortSignal, attempt: unknown) => Promise<Outcome>;
type Page = Record<string, any> & {calls: string[]};

const EFFECTS = ['receiveBoardSignals', 'checkClientVersion', 'showUpdateNotice', 'markSeen',
  'invalidateReplacedDemoPanes', 'handleOpen', 'checkDemoSceneUpdates', 'renderManagement',
  'renderRestore', 'pollWatched', 'pollHistory', 'pollLocalClients', 'tickSessionMarker', 'tickReferences', 'directLineAlive', 'restorePhoneLine', 'rememberKnownSessions'];

function page(inventory: (page: Page) => Loader): Page {
  const calls: string[] = [];
  const events = () => new EventTarget();
  const context = vm.createContext({
    AbortController, URLSearchParams, console, calls,
    setTimeout: () => 0, clearTimeout: () => {},   // only refresh() starts a request
    window: Object.assign(events(), {navigator: {onLine: true}}), document: Object.assign(events(), {hidden: false}),
    meshStopped: false, meshPageEpoch: 0, inventoryPoller: null, pageSignals: null,
    active: null, sessionInfoInventoryReady: false,
    phoneKeysInventoryReady: false, phoneKeysMinInventoryIssue: 0, syncPhoneKeyBar() {},
    dictation: null, inlineDictation: null, inlineDictationView: null,
    reportDictationInventory: () => {}, restorePendingCachedTerminals: () => {},
    localTransport: Object.freeze({}), data: {mesh: [], external: []}, lastListing: null, inventoryLoaded: false,
    inventoryObserved: false, pendingSessionLinks: new WeakSet(),
    paneInventoryIssue: 0, activityRanking: {}, clockOffset: 0, lastOpen: null, pageStartedAt: 0,
    controlProjection: {}, controlOpenFresh: false, controlOpenClockOffset: 0,
    renameReceipts: new Map(),
    restoringWorkspace: false, sessionWorkspaces: null,
    workspaceRestore: false, workspacePendingSelection: null, workspaceLaunchToOpen: null,
    managing: false, panes: [], active: null, location: {href: '/'},
    localMeshEffectsAllowed: () => context.meshContext !== null && !context.meshStopped,
    sessionRequestGate: {consider: () => calls.push('session-actions')},
    agentMailConsentGate: {consider: () => calls.push('agent-mail')},
    mailboxPanel: {note: () => {}},
    considerForgeWatch: () => {},
    accountSwitchPicker: {revalidate: () => {}},
    MeshSessionActivity: {update: (previous: unknown) => { calls.push('activity'); return previous; }},
    hostSilence: {update: () => {}, silent: () => false},
    listBatch: {request: () => calls.push('renderLists')},
    sessionsStatus: {render: () => {}},
    forgetKnownSessions: () => calls.push('forgetKnownSessions'),
    focusNames: () => [],
    isAdjacentPane: () => false, isHist: () => false, liveOf: () => null,
  }) as Page;
  for (const name of EFFECTS) context[name] = () => calls.push(name);
  vm.runInContext(read('pane-actions.js'), context);
  context.ClientPresentation = context.MeshPaneActions.clientPresentation;
  context.clientCatalogue = null;
  vm.runInContext(read('sessions-progress.js'), context);
  context.Progress = context.MeshSessionsProgress;
  context.paneTargets = context.MeshPaneActions.createTargetRegistry();
  context.find = (id: string) => context.data.mesh.find((session: {id: string}) => session.id === id);
  vm.runInContext(region('const rowAuthoritative =', '// outside terminals grouped'), context);
  vm.runInContext(region('function activeTerminalSessions()', '// Start with URLs and paths'), context);
  vm.runInContext(region('async function loadLocalInventory(', '// The sessions this page wants described first'), context);
  vm.runInContext(region('function validateInventorySnapshot(', '// One listing request at a time per tab'), context);
  vm.runInContext(region('function invalidatePhoneKeysInventory()', 'function syncPhoneKeyBar()'), context);
  vm.runInContext(region('function considerInteractiveApprovals(', 'const mailboxPanel ='), context);
  vm.runInContext(region('function startInventory(', '// "Where are we"'), context);
  vm.runInContext(region('function refresh() {', '// ---------------------------------------------------------------- restore after'), context);
  // This inventory fixture starts in All sessions, with no pending workspace action.
  // Run the real early-return branches of the hooks that consume an applied listing.
  vm.runInContext(region('function restoreWorkspaceSession() {', 'function updateWorkspaceScope('), context);
  vm.runInContext(region('function settleWorkspaceSelection() {', 'function startSessionWorkspaces('), context);
  vm.runInContext(region('function openWorkspaceLaunchWhenListed() {', 'function showCreatedSession('), context);
  // The local start's 401 hook (MeshUI.start in app.js): leave for the sign-in page.
  vm.runInContext(region('function signedOut() {', 'function localActionUnavailable() {'), context);
  context.meshContext = Object.freeze({inventory: inventory(context), transport: context.localTransport, unauthenticated: context.leaveForLogin});
  return context;
}

const snapshot = (created: number) => ({mesh: [{kind: 'mesh', id: 't1', name: 'shell', created}],
  external: [], management: {state: 'observed'}, portfolio: {created}});

function capture(context: Page, created: number) {
  const pane = {};
  context.paneTargets.observePane({pane, id: 't1', name: 'shell', sessionId: 't1', displayName: 'shell',
    created, view: 1, kind: 'mesh', available: true});
  return context.paneTargets.capture(pane);
}

describe('inventory pipeline', () => {
  test('only an accepted inventory replaces the real presentation catalogue snapshot', async () => {
    const catalogue = (name: string) => ({version: 1, clients: [{name,
      activity: {idle_support: 'observable'}, terminal: {newline: 'line-feed', scroll_recovery: null}}]});
    let next: Outcome = {kind: 'loaded', value: {...snapshot(1), client_capabilities: catalogue('fixture-one')}};
    const context = page(() => async () => next);
    await context.startInventory(context.meshContext);
    const session = {agent: {type: 'fixture-one'}};
    assert.equal(context.ClientPresentation.newline(context.clientCatalogue, session), '\n');
    const first = context.clientCatalogue;
    for (const refused of [{kind: 'failed', status: 503},
      {kind: 'loaded', value: {mesh: [], external: null, client_capabilities: catalogue('fixture-two')}}]) {
      next = refused;
      await context.refresh();
      assert.equal(context.clientCatalogue, first, 'a failed or invalid inventory cannot replace metadata');
    }
    next = {kind: 'loaded', value: {...snapshot(1), client_capabilities: catalogue('fixture-two')}};
    await context.refresh();
    assert.equal(context.ClientPresentation.newline(context.clientCatalogue, session), '\x1b\r', 'old declaration is removed');
    assert.equal(context.ClientPresentation.newline(context.clientCatalogue, {agent: {type: 'fixture-two'}}), '\n');
    for (const metadata of [undefined, {version: 2, clients: []}]) {
      next = {kind: 'loaded', value: {...snapshot(1), client_capabilities: metadata}};
      await context.refresh();
      assert.equal(context.clientCatalogue, null, 'accepted missing or malformed metadata clears specialized policy');
      assert.equal(context.data.portfolio.created, 1, 'generic inventory remains applied');
    }
  });
  test('an observed inventory refreshes Session Info and a failed inventory clears it', async () => {
    let next: Outcome = {kind: 'loaded', value: snapshot(1)};
    const context = page(() => async () => next);
    const info: string[] = [];
    context.active = {
      refreshSessionInfo: () => info.push('refresh'),
      clearSessionInfo: () => info.push('clear'),
    };
    await context.startInventory(context.meshContext);
    assert.equal(context.sessionInfoInventoryReady, true);
    assert.equal(context.phoneKeysInventoryReady, true);
    await context.refresh();
    assert.deepEqual(info, ['refresh', 'refresh'], 'an unchanged incarnation also revalidates contributions');

    next = {kind: 'failed', status: 503};
    await context.refresh();
    assert.equal(context.sessionInfoInventoryReady, false);
    assert.equal(context.phoneKeysInventoryReady, false);
    assert.deepEqual(info, ['refresh', 'refresh', 'clear']);
    assert.equal(context.data.portfolio.created, 1, 'a failed inventory retains the observed session');
  });

  test('network boundaries invalidate question evidence until a new online inventory', async () => {
    const context = page(() => async () => ({kind: 'loaded', value: snapshot(1)}));
    await context.startInventory(context.meshContext);
    assert.equal(context.phoneKeysInventoryReady, true);
    const previousIssue = context.paneInventoryIssue;
    context.window.dispatchEvent(new Event('offline'));
    assert.equal(context.phoneKeysInventoryReady, false);
    assert.equal(context.phoneKeysMinInventoryIssue, previousIssue + 1);
    await context.refresh();
    assert.equal(context.phoneKeysInventoryReady, false, 'a successful response while offline is not current question evidence');
    const offlineIssue = context.paneInventoryIssue;
    context.window.dispatchEvent(new Event('online'));
    assert.equal(context.phoneKeysInventoryReady, false);
    assert.equal(context.phoneKeysMinInventoryIssue, offlineIssue + 1);
    await context.refresh();
    assert.equal(context.phoneKeysInventoryReady, true);
  });

  test('an observed listing applies; failures, refusals and invalid listings change nothing', async () => {
    let next: Loader = async () => ({kind: 'loaded', value: snapshot(1)});
    let loads = 0;
    const context = page(() => (signal, attempt) => { loads++; return next(signal, attempt); });
    await context.startInventory(context.meshContext);
    assert.equal(context.data.portfolio.created, 1);
    // Every effect of an observed listing, in order (no open request, no management view here).
    assert.deepEqual(context.calls, ['rememberKnownSessions', 'session-actions', 'agent-mail', 'activity',
      'receiveBoardSignals', 'checkClientVersion', 'showUpdateNotice', 'directLineAlive', 'markSeen',
      'invalidateReplacedDemoPanes', 'restorePhoneLine', 'checkDemoSceneUpdates', 'renderLists', 'renderRestore', 'pollWatched', 'pollHistory', 'pollLocalClients', 'tickSessionMarker', 'tickReferences']);
    const oldTarget = capture(context, 1);
    assert.ok(oldTarget && context.paneTargets.valid(oldTarget));

    // A new incarnation of the same name retires the target captured on the old one.
    next = async () => ({kind: 'loaded', value: snapshot(2)});
    await context.refresh();
    assert.equal(context.paneTargets.valid(oldTarget), false);
    const currentTarget = capture(context, 2);
    const applied = context.data;
    const appliedCalls = context.calls.length;

    for (const loader of [async () => ({kind: 'failed', status: 503}), async () => { throw Error('offline'); },
      async () => ({kind: 'loaded', value: {mesh: [], external: null}}),
      async () => ({kind: 'loaded', value: {...snapshot(2), mesh: [{...snapshot(2).mesh[0], created: NaN}]}}),
      async () => ({kind: 'loaded', value: {...snapshot(2), mesh: [snapshot(2).mesh[0], snapshot(2).mesh[0]]}}),
      async () => ({kind: 'loaded', value: {...snapshot(2), transport_session_listing: {version: 2, coverage: {kind: 'complete'}}}})]) {
      next = loader as Loader;
      const before = loads;
      await context.refresh();
      assert.equal(loads, before + 1, 'the request really ran');
      assert.equal(context.data, applied);
      assert.equal(context.calls.length, appliedCalls, 'no effect runs for an answer that is not applied');
      assert.equal(context.paneTargets.valid(currentTarget), true);
    }

    let cleared = 0;
    context.panes = [{id: 't1', clear: () => { cleared++; }, header: () => {}}];
    next = async () => ({kind: 'loaded', value: {mesh: [], external: [], management: {state: 'observed'}}});
    await context.refresh();
    assert.equal(context.paneTargets.valid(currentTarget), false);
    assert.equal(cleared, 1, 'an observed empty inventory really does clear an ended pane');

    // A refusal stops the poller (the page goes to the login page): it applies nothing either.
    const emptied = context.data;
    const emptiedCalls = context.calls.length;
    next = async () => ({kind: 'refused'});
    await context.refresh();
    assert.equal(context.data, emptied);
    assert.equal(context.calls.length, emptiedCalls);
    assert.equal(context.inventoryPoller.state().stopped, true);
  });

  test('the local loader asks /api/sessions and sends a refused listing to the login page', async () => {
    const context = page(page => page.loadLocalInventory);
    const paths: string[] = [];
    context.requestLocal = async (url: string) => { paths.push(url); return {status: 200, ok: true, json: async () => snapshot(3)}; };
    assert.equal((await context.startInventory(context.meshContext))?.portfolio.created, 3);
    assert.deepEqual(paths, ['/api/sessions']);

    const before = context.data;
    context.requestLocal = async () => ({status: 503, ok: false});
    await context.refresh();
    assert.equal(context.data, before);
    assert.equal(context.location.href, '/');

    context.requestLocal = async () => ({status: 401, ok: false});
    await context.refresh();
    assert.equal(context.location.href, '/login');
    assert.ok(context.calls.includes('forgetKnownSessions'), 'a refused listing forgets the stored sessions');
    assert.equal(context.data, before);
    context.inventoryPoller.stop();
  });

  test('a scoped adapter listing replaces prior rows without treating scope exit as a session end', async () => {
    const context = page(page => page.loadLocalInventory);
    const transport = {};
    context.meshContext = Object.freeze({...context.meshContext, transport});
    let value = {...snapshot(10), transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'project-a'}}};
    const paths: string[] = [];
    context.requestLocal = async (url: string) => {
      paths.push(url);
      return {status: 200, ok: true, json: async () => value};
    };
    await context.startInventory(context.meshContext);
    assert.deepEqual(paths, ['/api/sessions'], 'an adapter receives an unmerged snapshot request');
    assert.equal(context.data.mesh.length, 1);
    const oldTarget = capture(context, 10);
    assert.ok(oldTarget && context.paneTargets.valid(oldTarget));

    let cleared = 0;
    context.panes = [{id: 't1', conn: {name: 'shell', created: 10}, clear: () => {cleared++;}, header: () => {}}];
    value = {...snapshot(11), mesh: [], transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'project-a'}}};
    await context.refresh();
    assert.deepEqual(context.data.mesh, []);
    assert.deepEqual(JSON.parse(JSON.stringify(context.lastListing.session_listing_reconciliation)), {
      visible: [], ended: [], leftScope: [{name: 'shell', created: 10}], revoked: [],
    });
    assert.equal(context.paneTargets.valid(oldTarget), false, 'a pane grant for the omitted incarnation is retired');
    assert.equal(cleared, 0, 'a scoped omission keeps an already-open pane attached');
    value = {...snapshot(12), mesh: [], transport_session_listing: {version: 1, coverage: {kind: 'complete'}}};
    await context.refresh();
    assert.deepEqual(JSON.parse(JSON.stringify(context.lastListing.session_listing_reconciliation)), {
      visible: [], ended: [{name: 'shell', created: 10}], leftScope: [], revoked: [],
    }, 'the attached incarnation remains known after it leaves scope');
    assert.equal(cleared, 1, 'a later complete omission closes the pane that survived scope exit');
    context.inventoryPoller.stop();
  });

  test('an explicit revocation hides a stale row and reaches the UI even without a prior row', async () => {
    const context = page(page => page.loadLocalInventory);
    context.meshContext = Object.freeze({...context.meshContext, transport: {}});
    const revoked = {name: 'revoked', created: 20};
    const value = {...snapshot(20), mesh: [{...snapshot(20).mesh[0], id: 't-revoked', ...revoked}],
      transport_session_listing: {version: 1, coverage: {kind: 'scoped', scope: 'project-a'}, revoked: [revoked]}};
    context.requestLocal = async () => ({status: 200, ok: true, json: async () => value});
    let cleared = 0;
    context.panes = [{id: 'arbitrary-pane-id', conn: {name: revoked.name, created: revoked.created}, clear: () => {cleared++;}, header: () => {}}];
    await context.startInventory(context.meshContext);
    assert.deepEqual(context.data.mesh, [], 'a stale row included beside its revocation is never visible');
    assert.deepEqual(JSON.parse(JSON.stringify(context.lastListing.session_listing_reconciliation)), {
      visible: [], ended: [], leftScope: [], revoked: [revoked],
    });
    assert.deepEqual(context.paneTargets.identity('t-revoked'), null);
    assert.equal(cleared, 1, 'an explicit revocation closes the matching pane even when its row is stale');
    context.inventoryPoller.stop();
  });

  test('an explicit complete listing reports an absent incarnation as ended', async () => {
    const context = page(page => page.loadLocalInventory);
    context.meshContext = Object.freeze({...context.meshContext, transport: {}});
    let value = {...snapshot(30), transport_session_listing: {version: 1, coverage: {kind: 'complete'}}};
    context.requestLocal = async () => ({status: 200, ok: true, json: async () => value});
    await context.startInventory(context.meshContext);
    value = {...snapshot(31), mesh: [], transport_session_listing: {version: 1, coverage: {kind: 'complete'}}};
    await context.refresh();
    assert.deepEqual(JSON.parse(JSON.stringify(context.lastListing.session_listing_reconciliation)), {
      visible: [], ended: [{name: 'shell', created: 30}], leftScope: [], revoked: [],
    });
    context.inventoryPoller.stop();
  });

  test('a legacy listing without management metadata is complete and closes an omitted pane', async () => {
    const context = page(page => page.loadLocalInventory);
    context.meshContext = Object.freeze({...context.meshContext, transport: {}});
    let value: Record<string, unknown> = {...snapshot(40), management: undefined};
    context.requestLocal = async () => ({status: 200, ok: true, json: async () => value});
    await context.startInventory(context.meshContext);
    const oldTarget = capture(context, 40);
    assert.ok(oldTarget && context.paneTargets.valid(oldTarget));
    let cleared = 0;
    context.panes = [{id: 'arbitrary-pane-id', conn: {name: 'shell', created: 40}, clear: () => {cleared++;}, header: () => {}}];
    value = {mesh: [], external: []};
    await context.refresh();
    assert.deepEqual(JSON.parse(JSON.stringify(context.lastListing.session_listing_reconciliation)), {
      visible: [], ended: [{name: 'shell', created: 40}], leftScope: [], revoked: [],
    });
    assert.equal(context.paneTargets.valid(oldTarget), false, 'the complete legacy inventory retires its old identity');
    assert.equal(cleared, 1, 'an omitted legacy incarnation closes its open pane');
    context.inventoryPoller.stop();
  });

  test('a legacy row without an incarnation cannot replace an ended pane', async () => {
    const context = page(page => page.loadLocalInventory);
    context.meshContext = Object.freeze({...context.meshContext, transport: {}});
    let value: Record<string, unknown> = {...snapshot(40), management: undefined};
    context.requestLocal = async () => ({status: 200, ok: true, json: async () => value});
    await context.startInventory(context.meshContext);
    let cleared = 0;
    context.panes = [{id: 't1', conn: {name: 'shell', created: 40}, clear: () => {cleared++;}, header: () => {}}];
    value = {...snapshot(40), management: undefined,
      mesh: [{...snapshot(40).mesh[0], created: null}]};
    await context.refresh();
    assert.deepEqual(JSON.parse(JSON.stringify(context.lastListing.session_listing_reconciliation.ended)),
      [{name: 'shell', created: 40}]);
    assert.equal(cleared, 1, 'a row with no incarnation cannot keep the ended connection attached');
    context.inventoryPoller.stop();
  });

  test('an unconfirmed terminal session link cannot follow an observed replacement', async () => {
    let value = snapshot(40);
    const context = page(() => async () => ({kind: 'loaded', value}));
    await context.startInventory(context.meshContext);
    const connection = {name: 'shell', created: 40};
    context.pendingSessionLinks.add(connection);
    const cancelled: unknown[] = [];
    let retried = 0;
    context.panes = [{id: 't1', conn: connection, cancelSessionLink: (c: unknown) => cancelled.push(c),
      attach: () => {retried++;}, header: () => {}}];

    await context.refresh();
    assert.deepEqual(cancelled, [], 'an unchanged observed incarnation remains eligible');
    assert.equal(retried, 0);

    value = snapshot(41);
    await context.refresh();
    assert.equal(cancelled.length, 1, 'the pending link is cancelled on replacement');
    assert.equal(cancelled[0], connection, 'the cancelled connection is the original object');
    assert.equal(retried, 0, 'the replacement must not receive a terminal connection');
    context.inventoryPoller.stop();
  });

  test('a metadata-free local pending skeleton does not retire identities', async () => {
    const context = page(page => page.loadLocalInventory);
    let value = {...snapshot(45), management: {state: 'pending'}};
    context.requestLocal = async () => ({status: 200, ok: true, json: async () => value});
    let cleared = 0;
    context.panes = [{id: 't1', conn: {name: 'shell', created: 44}, clear: () => {cleared++;},
      attach: () => {}, header: () => {}}];
    await context.startInventory(context.meshContext);
    assert.equal(context.inventoryLoaded, true, 'the skeleton remains available for presentation');
    assert.equal(context.paneTargets.identity('t1'), null, 'pending rows grant no pane identity');
    assert.equal(context.lastListing.session_listing_reconciliation, undefined, 'pending is not a complete legacy listing');
    assert.equal(cleared, 0, 'a pending local snapshot cannot close an attached pane');

    value = snapshot(45);
    await context.refresh();
    assert.equal(context.paneTargets.identity('t1')?.created, 45, 'the later observed listing grants the identity');
    context.inventoryPoller.stop();
  });

  test('a locally unavailable listing does not retire identities or clear attached panes', async () => {
    const context = page(page => page.loadLocalInventory);
    let value = snapshot(46);
    context.requestLocal = async () => ({status: 200, ok: true, json: async () => value});
    await context.startInventory(context.meshContext);
    const oldTarget = capture(context, 46);
    assert.ok(oldTarget && context.paneTargets.valid(oldTarget));
    let cleared = 0;
    context.panes = [{id: 't1', conn: {name: 'shell', created: 46}, clear: () => {cleared++;}, header: () => {}}];

    value = {...snapshot(47), mesh: [], management: {state: 'unavailable'},
      transport_session_listing: {version: 1, coverage: {kind: 'complete'}}};
    await context.refresh();

    assert.equal(context.paneTargets.valid(oldTarget), true, 'an unavailable local inventory is not an authoritative omission');
    assert.equal(cleared, 0, 'an unavailable local inventory cannot close an attached pane');
    context.inventoryPoller.stop();
  });

  test('requests to open a pane wait until the saved panes are restored', async () => {
    const started = Date.now() / 1000;   // the server's clock is the page's here
    const opens = [{seq: 1, at: started - 5}, {seq: 2, at: started + 5}];   // made before and after the page started
    const context = page(() => async () => ({kind: 'loaded', value: {...snapshot(1), now: Date.now() / 1000, opens}}));
    context.pageStartedAt = started;
    context.restoringWorkspace = true;
    await context.startInventory(context.meshContext);
    assert.equal(context.calls.includes('handleOpen'), false, 'no anchor pane may exist yet during the restore');
    assert.equal(context.lastOpen, null, 'and no cutoff is taken');
    context.restoringWorkspace = false;
    context.consumeOpens();
    assert.deepEqual(context.calls.filter((call) => call === 'handleOpen'), ['handleOpen'], 'the later one only');
    assert.equal(context.lastOpen, 2);
    context.inventoryPoller.stop();
  });

  test('a refusal that arrives after disposal does not navigate', async () => {
    let release: (response: unknown) => void = () => {};
    let issued!: () => void;
    const started = new Promise<void>(resolve => {issued = resolve;});
    const context = page(page => page.loadLocalInventory);
    context.requestLocal = () => new Promise(resolve => { release = resolve; issued(); });
    context.location.href = '/stay';
    const first = context.startInventory(context.meshContext);
    await started;
    context.meshStopped = true;
    release({status: 401, ok: false});
    await first;
    assert.equal(context.location.href, '/stay');
    assert.equal(context.calls.includes('forgetKnownSessions'), false);
    context.inventoryPoller.stop();
  });
});

// The 401 hook MeshUI.start passes on: the local default only when the option is absent, an explicit
// null (no hook) kept, the local mesh's included.
describe('start options: the unauthenticated hook', () => {
  function startWith(options: Record<string, unknown>): unknown {
    const given: Record<string, unknown>[] = [];
    const localTransport = {local: true};
    const status = {dataset: {state: ''}, textContent: '', hidden: true};
    const context = vm.createContext({
      localTransport, loadLocalInventory: () => {}, leaveForLogin: () => {}, moveRecentFoldersToRunner: () => {},
      $: (selector: string) => selector === '#transport-status' ? status : {textContent: selector},
      MeshI18n: {ready: Promise.resolve()}, meshContext: null, meshStopped: false,
      meshTransportUnavailable: false,
      MeshPaneActions: {transport: {checkTransport: (transport: unknown) => transport}},
      startMesh: (args: Record<string, unknown>) => { given.push(args); return Promise.resolve(); },
    });
    vm.runInContext(region('const START_OPTIONS =', 'function startLocalMesh('), context);
    context.start(options);
    assert.equal(given.length, 1);
    return given[0].unauthenticated === context.leaveForLogin ? 'leaveForLogin' : given[0].unauthenticated;
  }
  test('absent: the local mesh leaves for /login, another transport has none', () => {
    assert.equal(startWith({}), 'leaveForLogin');
    assert.equal(startWith({transport: {}, storagePrefix: 'remote'}), null);
  });
  test('an explicit null keeps the hook off, locally too', () => {
    assert.equal(startWith({unauthenticated: null}), null);
    assert.equal(startWith({transport: {}, storagePrefix: 'remote', unauthenticated: null}), null);
  });
});
