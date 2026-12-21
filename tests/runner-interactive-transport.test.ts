// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {prepareInteractiveRunnerTransport} from '../static/runner-interactive-transport.ts';
import {publicRunnerStoragePrefix, startVerifiedPublicMesh} from '../static/public-interactive-mesh.ts';
import type {BrowserRunnerConnection} from '../static/browser-runner-follow.ts';
import type {RunnerResizeResult} from '../static/runner-interactive-v3.ts';
import type {TerminalEvents, TerminalOpen} from '../static/transport-contract.ts';

const session = {name: 'selected', created: 12};
const ackId = 'a'.repeat(32) + '_7_' + 'b'.repeat(32);
const spec: TerminalOpen = {name: session.name, created: session.created, rows: 24, cols: 80,
  inputAck: {version: 1, created: session.created, id: ackId}};
const historyEnd = '{"t":"history_end"}';
const flush = async () => {for (let i = 0; i < 10; i++) await Promise.resolve();};
const waitForSource = async (f: {readonly sourceOpened: number}) => {
  for (let i = 0; i < 100 && f.sourceOpened === 0; i++)
    await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(f.sourceOpened, 1);
};

function fixture() {
  let sourceEvents: TerminalEvents | null = null;
  let sourceOpened = 0, requests = 0, consents = 0, closed = 0;
  const controls: unknown[] = [];
  let sizeListener: ((size: {rows: number; cols: number; owner: 'you' | 'other' | 'none'},
    beforeResizeAck: boolean) => void) | null = null;
  const control = {
    state: 'granted' as const, close() {controls.push('close');},
    setSizeListener(listener: typeof sizeListener) {sizeListener = listener;},
    async input(bytes: Uint8Array) {controls.push(['input', new TextDecoder().decode(bytes)]); return true;},
    async resize(rows: number, cols: number): Promise<RunnerResizeResult> {controls.push(['resize', rows, cols]);
      return {accepted: true, rows, cols, owner: 'you'};},
  };
  const transport = {
    version: 1 as const,
    capabilities: {documents: 'unsupported' as const, push: false, terminalMode: 'output-only' as const,
      terminalHistory: 'blocks' as const},
    async open() {},
    async request(path: string) {requests++; assert.equal(path, '/api/sessions');
      return Response.json({mesh: [], external: []});},
    openTerminal(actual: TerminalOpen, events: TerminalEvents) {
      assert.deepEqual(actual, {...spec, rows: 24, cols: 80, inputAck: null, mode: 'output-only'});
      sourceEvents = events;
      queueMicrotask(() => {sourceOpened++; events.opened();});
      return {get state() {return 'open' as const;}, close() {closed++; events.closed({opened: true, code: 1000, reason: 'closed'});}};
    },
    onUnavailable() {return () => {};}, dispose() {},
  };
  const connection = {session, transport, close() {closed++;},
    async requestInteractive(_signal: AbortSignal) {consents++; return control;}} as unknown as BrowserRunnerConnection;
  return {connection, control, controls,
    sizeReport(size: {rows: number; cols: number; owner: 'you' | 'other' | 'none'},
      beforeResizeAck = false) {sizeListener?.(size, beforeResizeAck);},
    frame(frame: string | ArrayBuffer) {sourceEvents?.frame(frame);},
    get sourceOpened() {return sourceOpened;}, get requests() {return requests;},
    get consents() {return consents;}, get closed() {return closed;}};
}

test('hosted account starts Mesh only after exact proof and separate consent', async () => {
  const f = fixture();
  const runner = {registrationId: 'reg', runnerId: 'run'};
  const paired = {state: 'pairing_verified' as const, selection: {...runner, id: 'A'.repeat(43)},
    connection: f.connection};
  let awaiting = 0;
  let starts = 0, prefix = '';
  let terminalMode: string | undefined;
  const pending = startVerifiedPublicMesh(paired, runner, 'A'.repeat(43),
    new AbortController().signal, async options => {
      starts++;
      prefix = options.storagePrefix;
      terminalMode = options.transport.capabilities.terminalMode;
      assert.equal(options.unauthenticated, null);
      return {dispose() {options.transport.dispose();}};
    }, () => { awaiting++; });
  await waitForSource(f);
  assert.equal(awaiting, 0);
  assert.equal(starts, 0, 'MeshUI cannot start before the history marker or interactive consent');
  f.frame(historyEnd);
  const page = await pending;
  assert.equal(awaiting, 1);
  assert.equal(starts, 1);
  assert.equal(terminalMode, 'interactive');
  assert.match(prefix, /^remote_[A-Za-z0-9_-]{43}$/);
  assert.equal(prefix, await publicRunnerStoragePrefix('A'.repeat(43), runner));
  assert.notEqual(prefix, await publicRunnerStoragePrefix('E'.repeat(43), runner));
  assert.notEqual(prefix, await publicRunnerStoragePrefix('A'.repeat(43), {...runner, runnerId: 'other'}));
  page.dispose();
});

test('hosted account refuses a foreign tuple before transport and disposes after startup failure', async () => {
  const f = fixture();
  const runner = {registrationId: 'reg', runnerId: 'run'};
  const paired = {state: 'pairing_verified' as const, selection: {...runner, id: 'A'.repeat(43)},
    connection: f.connection};
  await assert.rejects(startVerifiedPublicMesh(paired, {...runner, runnerId: 'foreign'},
    'A'.repeat(43), new AbortController().signal, async () => {throw new Error('must_not_start');}),
  /public_runner_ui_scope_invalid/);
  assert.equal(f.sourceOpened, 0);
  const pending = startVerifiedPublicMesh(paired, runner, 'A'.repeat(43),
    new AbortController().signal, async () => {throw new Error('ui_start_failed');});
  await waitForSource(f); f.frame(historyEnd);
  await assert.rejects(pending, /ui_start_failed/);
  assert.ok(f.closed > 0);
});

test('paired document requests stay on the granted channel and never fall through to inventory', async () => {
  const url = '/view/runner-document/' + 'a'.repeat(32) + '?raw=1';
  for (const enabled of [false, true]) {
    const f = fixture();
    const abort = new AbortController();
    let reads = 0;
    let uploads = 0;
    const connection = enabled ? {...f.connection, async requestUpload() { uploads++; return new Response(); }, async requestDocument(input: string) {
      assert.ok(input === url || input === '/api/view');
      reads++;
      return new Response('sample');
    }} : f.connection;
    const preparing = prepareInteractiveRunnerTransport(connection, abort.signal);
    await waitForSource(f);
    f.frame(historyEnd);
    const transport = await preparing;
    assert.equal(transport.capabilities.documents, enabled ? 'request' : 'unsupported');
    assert.equal((await transport.request('/api/upload?name=test', {method: 'POST', body: new Blob(['x'])})).status, enabled ? 200 : 403);
    assert.equal(uploads, Number(enabled));
    const response = await transport.request(url, {destination: 'empty'});
    assert.equal(response.status, enabled ? 200 : 403);
    assert.equal((await transport.request('/api/view', {method: 'POST'})).status, enabled ? 200 : 403);
    assert.equal(f.requests, 0);
    assert.equal(reads, 2 * Number(enabled));
    abort.abort();
    await assert.rejects(transport.request(url), {name: 'TransportUnavailableError'});
    await assert.rejects(transport.request('/api/upload?name=test', {method: 'POST', body: new Blob(['x'])}),
      {name: 'TransportUnavailableError'});
    assert.equal(uploads, Number(enabled));
    assert.equal(reads, 2 * Number(enabled));
  }
});

test('one verified direct channel replays history before publishing interactive ACK capability', async () => {
  const f = fixture();
  const aborter = new AbortController();
  const preparing = prepareInteractiveRunnerTransport(f.connection, aborter.signal);
  await flush();
  assert.equal(f.sourceOpened, 1);
  f.frame(new TextEncoder().encode('history').buffer);
  assert.equal(f.consents, 0, 'control is never requested before history_end');
  f.frame(historyEnd);
  const bridge = await preparing;
  assert.equal(f.consents, 1);
  assert.equal(bridge.capabilities.terminalMode, 'interactive');
  assert.equal(bridge.capabilities.terminalHistory, 'blocks');
  const received: (string | ArrayBuffer)[] = [];
  const channel = bridge.openTerminal(spec, {opened() {received.push('opened');}, frame(data) {received.push(data);},
    closed() {received.push('closed');}});
  await flush();
  assert.equal(channel.state, 'open');
  assert.equal(received[0], 'opened');
  assert.deepEqual(JSON.parse(received[1] as string), {t: 'bound', ...session});
  assert.equal(new TextDecoder().decode(received[2] as ArrayBuffer), 'history');
  assert.equal(received[3], historyEnd);
  assert.deepEqual(JSON.parse(received[4] as string), {t: 'input_capability', created: 12,
    id: ackId, supported: true});
  f.frame(new TextEncoder().encode('live').buffer);
  assert.equal(new TextDecoder().decode(received[5] as ArrayBuffer), 'live');
  await bridge.request('/api/sessions');
  assert.equal(f.requests, 1, 'scoped data uses only the injected direct provider');
  channel.send(JSON.stringify({t: 'h', client_id: 'a'.repeat(32) + '_1_selected_4028000000000000', dirty: true}));
  channel.send(JSON.stringify({t: 'r', rows: 24, cols: 80}));
  await flush();
  assert.deepEqual(f.controls[0], ['resize', 24, 80]);
  assert.deepEqual(JSON.parse(received[6] as string), {t: 's', rows: 24, cols: 80, owner: 'you'});
  channel.send(Uint8Array.from([0, 0, 0, 1, 120]));
  await flush();
  assert.deepEqual(f.controls[1], ['input', 'x']);
  assert.deepEqual(JSON.parse(received[7] as string), {t: 'input_ack', created: 12,
    id: ackId, seq: 1, input_ack: true});
  bridge.dispose();
  assert.ok(f.closed > 0);
});

test('a refused size claim reports the native PTY geometry and keeps input available', async () => {
  const f = fixture();
  f.control.resize = async (rows, cols) => {f.controls.push(['resize', rows, cols]);
    return {accepted: false, rows: 40, cols: 120, owner: 'other'};};
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const frames: string[] = [];
  const channel = bridge.openTerminal(spec, {opened() {}, frame(data) {
    if (typeof data === 'string') frames.push(data);
  }, closed() {frames.push('closed');}});
  await flush();
  channel.send(JSON.stringify({t: 'r', rows: 24, cols: 80}));
  await flush();
  assert.deepEqual(f.controls[0], ['resize', 24, 80]);
  assert.ok(frames.some(frame => frame === JSON.stringify({t: 's', rows: 40, cols: 120, owner: 'other'})));
  assert.equal(channel.state, 'open');
  channel.send(JSON.stringify({t: 'r', rows: 24, cols: 80, size: 'keep'}));
  await flush();
  assert.equal(f.controls.length, 1, 'keep does not become a native claim');
  f.sizeReport({rows: 50, cols: 140, owner: 'other'});
  assert.ok(frames.some(frame => frame === JSON.stringify({t: 's', rows: 50, cols: 140, owner: 'other'})));
  assert.equal(channel.state, 'open');
  channel.send(Uint8Array.from([0, 0, 0, 1, 120]));
  await flush();
  assert.ok(frames.some(frame => frame.includes('"input_ack"')));
  bridge.dispose();
});

test('a size report received during resize is published after its ACK geometry', async () => {
  const f = fixture();
  f.control.resize = async () => {
    f.sizeReport({rows: 50, cols: 140, owner: 'other'});
    return {accepted: true, rows: 24, cols: 80, owner: 'you'};
  };
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const sizes: string[] = [];
  const channel = bridge.openTerminal(spec, {opened() {}, frame(data) {
    if (typeof data === 'string' && data.startsWith('{"t":"s"')) sizes.push(data);
  }, closed() {}});
  await flush();
  channel.send(JSON.stringify({t: 'r', rows: 24, cols: 80}));
  await flush();
  assert.deepEqual(sizes.map(frame => JSON.parse(frame)), [
    {t: 's', rows: 24, cols: 80, owner: 'you'},
    {t: 's', rows: 50, cols: 140, owner: 'other'},
  ]);
  bridge.dispose();
});

test('a size report preceding a refused resize ACK cannot overwrite its newer native geometry', async () => {
  const f = fixture();
  f.control.resize = async () => {
    f.sizeReport({rows: 40, cols: 120, owner: 'other'}, true);
    return {accepted: false, rows: 50, cols: 140, owner: 'other'};
  };
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const sizes: string[] = [];
  const channel = bridge.openTerminal(spec, {opened() {}, frame(data) {
    if (typeof data === 'string' && data.startsWith('{"t":"s"')) sizes.push(data);
  }, closed() {}});
  await flush();
  channel.send(JSON.stringify({t: 'r', rows: 24, cols: 80}));
  await flush();
  assert.deepEqual(sizes.map(frame => JSON.parse(frame)), [
    {t: 's', rows: 40, cols: 120, owner: 'other'},
    {t: 's', rows: 50, cols: 140, owner: 'other'},
  ]);
  bridge.dispose();
});

test('scope mismatch, premature input and abort fail closed without a second channel', async () => {
  const f = fixture();
  const aborter = new AbortController();
  const preparing = prepareInteractiveRunnerTransport(f.connection, aborter.signal);
  await flush(); f.frame(historyEnd);
  const bridge = await preparing;
  assert.throws(() => bridge.openTerminal({...spec, name: 'other'}, {opened() {}, frame() {}, closed() {}}),
    /runner_terminal_scope_invalid/);
  const channel = bridge.openTerminal(spec, {opened() {}, frame() {}, closed() {}});
  assert.throws(() => channel.send(Uint8Array.from([0, 0, 0, 1, 120])), /runner_terminal_closed/);
  await flush();
  aborter.abort();
  assert.equal(channel.state, 'closed');
  assert.throws(() => bridge.openTerminal(spec, {opened() {}, frame() {}, closed() {}}),
    /runner_terminal_scope_invalid/);
});

test('a throwing UI callback closes the verified channel', async () => {
  const f = fixture();
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const channel = bridge.openTerminal(spec, {opened() {throw new Error('render_failed');},
    frame() {}, closed() {}});
  await flush();
  assert.equal(channel.state, 'closed');
  assert.ok(f.closed > 0);
});

test('opened callback cannot send input before capability is published', async () => {
  const f = fixture();
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  let channel!: ReturnType<typeof bridge.openTerminal>;
  let earlyRejected = false;
  channel = bridge.openTerminal(spec, {opened() {
    try {channel.send(Uint8Array.from([0, 0, 0, 1, 120]));}
    catch {earlyRejected = true;}
  }, frame() {}, closed() {}});
  await flush();
  assert.equal(earlyRejected, true);
  assert.equal(f.controls.length, 0);
  bridge.dispose();
});

test('one UI input ACK follows all bounded native chunks', async () => {
  const f = fixture();
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const frames: string[] = [];
  const channel = bridge.openTerminal(spec, {opened() {}, frame(data) {
    if (typeof data === 'string') frames.push(data);
  }, closed() {}});
  await flush();
  const payload = new Uint8Array(4 + 9000);
  new DataView(payload.buffer).setUint32(0, 1);
  payload.fill(120, 4);
  channel.send(payload);
  await flush();
  const chunks = f.controls.filter((item): item is [string, string] => Array.isArray(item));
  assert.deepEqual(chunks.map(item => item[1].length), [8192, 808]);
  assert.equal(frames.filter(frame => frame.includes('"input_ack"')).length, 1);
  bridge.dispose();
});

test('second rejected native chunk closes with uncertain UI input and no whole-frame ACK', async () => {
  const f = fixture();
  let nativeCalls = 0;
  f.control.input = async () => ++nativeCalls === 1;
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const frames: string[] = [];
  const channel = bridge.openTerminal(spec, {opened() {}, frame(data) {
    if (typeof data === 'string') frames.push(data);
  }, closed() {frames.push('closed');}});
  await flush();
  const payload = new Uint8Array(4 + 8193);
  new DataView(payload.buffer).setUint32(0, 1);
  payload.fill(120, 4);
  channel.send(payload);
  await flush();
  assert.equal(nativeCalls, 2);
  assert.equal(frames.some(frame => frame.includes('"input_ack"')), false);
  assert.equal(channel.state, 'closed');
  assert.ok(f.closed > 0);
});

test('source close before opened microtask reaches MeshUI exactly once', async () => {
  const f = fixture();
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const events: string[] = [];
  const channel = bridge.openTerminal(spec, {opened() {events.push('opened');}, frame() {},
    closed() {events.push('closed');}});
  // The owning source closes before the queued opened callback.
  bridge.dispose();
  await flush();
  assert.deepEqual(events, ['closed']);
  assert.equal(channel.state, 'closed');
});

test('a frame between terminal creation and opened stays behind the bound event', async () => {
  const f = fixture();
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const seen: string[] = [];
  bridge.openTerminal(spec, {opened() {seen.push('opened');}, frame(data) {
    seen.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
  }, closed() {seen.push('closed');}});
  f.frame(new TextEncoder().encode('between').buffer);
  await flush();
  assert.equal(seen[0], 'opened');
  assert.ok(seen[1]?.includes('"t":"bound"'));
  assert.ok(seen.indexOf('between') > 1);
  assert.ok(seen.indexOf('between') < seen.findIndex(frame => frame.includes('"input_capability"')));
  bridge.dispose();
});

test('native resize contention reports other owner without closing the PTY', async () => {
  const f = fixture();
  f.control.resize = async () => ({accepted: false, rows: 40, cols: 120, owner: 'other'});
  const pending = prepareInteractiveRunnerTransport(f.connection, new AbortController().signal);
  await flush(); f.frame(historyEnd);
  const bridge = await pending;
  const frames: string[] = [];
  const channel = bridge.openTerminal(spec, {opened() {}, frame(data) {
    if (typeof data === 'string') frames.push(data);
  }, closed() {frames.push('closed');}});
  await flush();
  channel.send(JSON.stringify({t: 'r', rows: 25, cols: 81}));
  await flush();
  assert.ok(frames.some(frame => frame === JSON.stringify({t: 's', rows: 40, cols: 120, owner: 'other'})));
  assert.equal(channel.state, 'open');
  bridge.dispose();
});

test('abort during interactive consent closes a late grant', async () => {
  const f = fixture();
  let grant!: (value: Awaited<ReturnType<NonNullable<BrowserRunnerConnection['requestInteractive']>>>) => void;
  let grantCloses = 0;
  const connection = {...f.connection,
    requestInteractive: () => new Promise(resolve => {grant = resolve;})} as BrowserRunnerConnection;
  const aborter = new AbortController();
  const pending = prepareInteractiveRunnerTransport(connection, aborter.signal);
  await flush(); f.frame(historyEnd); await flush();
  aborter.abort();
  grant({state: 'granted', close() {grantCloses++;}, setSizeListener() {}, async request() {return true;},
    async input() {return true;}, async resize() {return {accepted: true, rows: 24, cols: 80,
      owner: 'you' as const};}, receive() {return true;}});
  await assert.rejects(pending, /runner_control_unavailable/);
  assert.ok(grantCloses > 0);
});
