// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Terminals through another transport adapter (static/transport-contract.ts, openTerminal): static/app.js's
// terminal handle and Pane run in a node:vm context over the in-memory adapter of
// tests/helpers/test-transport.ts, which plays the far end of each channel. Covered: the channel's spec;
// text and binary frames, interleaved, reach the UI in order; `bound`, `g` and `s`; v1 and v2 input
// acknowledgment round trips; a send that throws leaves the input uncertain and nothing is resent after the
// reconnection; "restarting" and a channel that never opened; reconnection with a backoff through the same
// adapter; "unavailable" stops the retries, before or after onUnavailable, and every later attachment;
// dispose() closes each channel with one "disposed" event before it returns. An output-only adapter that
// delivers history in blocks (terminalHistory "blocks"): 0, 1 and N blocks, with and without live output after
// them, the end-of-history marker ending the loading state, a marker that never comes, a close during the
// history, and the default first-frame history where the marker means nothing.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import vm from 'node:vm';
import {createTestTransport, type TestTerminal, type TestTransportOptions} from './helpers/test-transport.ts';

const root = path.resolve(import.meta.dirname, '..');
const APP = fs.readFileSync(path.join(root, 'static/app.js'), 'utf8');
const enc = (text: string) => new TextEncoder().encode(text);
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const CREATED = 42;
const NONCE = 'ab'.repeat(16);

// The app's terminal code in a vm context whose transport is the test adapter.
function harness(capabilities: string[] = [], options: TestTransportOptions = {}) {
  const adapter = createTestTransport(options);
  const timers = new Map<number, {callback: () => void; delay: number}>();
  const frames: (() => void)[] = [], output: string[] = [], states: [string, boolean | undefined][] = [];
  let serial = 0, restarts = 0, refreshes = 0;
  const context = vm.createContext({Uint8Array, TextEncoder, TextDecoder, crypto, DataView,
    requireLocalMesh: () => {}, localMeshEffectsAllowed: () => true,
    localActionUnavailable: () => false, t: (key: string) => key, recoveredLineTarget: null, touch: false,
    inputLeaseTab: 'a'.repeat(32), humanInputScopes: new Map(), enc: new TextEncoder(), active: null, inventoryLoaded: true, meshCacheFocusRevision: 0,
    lastListing: {management: {state: 'observed'}},
    lineDirect: null, lineRecovery: null, composeOwner: null, composeRecovery: [],
    renderInlineDictation: () => {}, cancelInlineCapture: () => {},
    find: (name: string) => ({id: name, name, kind: 'mesh', created: CREATED, pty_capabilities: capabilities}),
    updateKeys: () => {}, flash: () => {}, refresh: async () => { refreshes++; },
    data: {mesh: [{id: 'alpha', created: CREATED}]},
    inventoryPoller: {noteRestart: () => { restarts++; }, state: () => ({failures: 0})},
    meshContext: {transport: adapter.transport, capabilities: adapter.transport.capabilities},
    rowAuthoritative: () => true, paneTargets: {identity: (id: string) => ({name: id, created: CREATED})},
    requestAnimationFrame: (callback: () => void) => { frames.push(callback); return frames.length; },
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({height: '600px'}),
    setTimeout: (callback: () => void, delay: number) => { const id = ++serial; timers.set(id, {callback, delay}); return id; },
    clearTimeout: (id: number) => timers.delete(id),
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'static/pane-actions.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'static/sessions-progress.js'), 'utf8') +
    '\nconst Progress = globalThis.MeshSessionsProgress;', context);
  const start = APP.indexOf('function localTerminalSocketReady('), end = APP.indexOf('function webLabel(s) {', start);
  assert.ok(start > 0 && end > start);
  vm.runInContext(APP.slice(start, end) + '\nglobalThis.TestPane = Pane;', context);
  const pane = Object.assign(Object.create(context.TestPane.prototype), {
    id: 'alpha', conn: null, inputLeases: new Map(), inputAcks: new Map(), inputLeaseSlot: 7,
    recoveredLineDrafts: new Map(), autoReconnectInputs: new Set(),
    limitedBanner: {hidden: true}, limitedKeyboard: {hidden: true},
    termEl: {hidden: false, classList: {remove() {}}, removeAttribute() {}},
    term: {rows: 24, cols: 80, reset() {}, write(_data: unknown, done?: () => void) { done?.(); }},
    fit: {proposeDimensions: () => ({rows: 30, cols: 100}), fit() { pane.term.rows = 30; pane.term.cols = 100; }},
    setConn: (text: string, bad?: boolean) => states.push([text, bad]),
    renderRetainedInput: () => {},
    output: (value: string | Uint8Array, done?: () => void) => {
      output.push(typeof value === 'string' ? value : new TextDecoder().decode(value)); done?.();
    },
    resumeFollowing: () => {}, enterReplayGeometry: () => {}, leaveReplayGeometry: () => {},
    armAutoRedraw: () => {}, bumpAutoRedraw: () => {}, bumpInitialFollow: () => {},
    dropReaderAnchor: () => {}, scheduleAutomaticReconnect: () => {}, noteOutputAway: () => {},
  });
  const delays = () => [...timers.values()].map(timer => timer.delay);
  const runDelay = (delay: number) => {
    const found = [...timers].filter(([, timer]) => timer.delay === delay);
    assert.equal(found.length, 1, `one timer at ${delay} (have ${delays()})`);
    const [id, timer] = found[0]!; timers.delete(id); timer.callback();
  };
  const attach = async () => {
    await adapter.transport.open();
    pane.attach('alpha');
    frames.splice(0).forEach(callback => callback());
    runDelay(100);
    await flush();
  };
  const last = (): TestTerminal => adapter.terminals.at(-1)!;
  // The far end accepts the attachment: bound, an empty replay, the PTY's size.
  const accept = (terminal = last()) => {
    terminal.open();
    terminal.frame(JSON.stringify({t: 'bound', name: 'alpha', created: CREATED}));
    terminal.frame([]);
  };
  const binary = (terminal: TestTerminal) => terminal.sent.filter(frame => typeof frame !== 'string') as number[][];
  const text = (terminal: TestTerminal) => terminal.sent.filter(frame => typeof frame === 'string').map(frame => JSON.parse(frame as string));
  const runFrames = () => frames.splice(0).forEach(callback => callback());
  return {adapter, context, pane, timers, output, states, attach, accept, last, binary, text, runDelay, delays, runFrames,
    restarts: () => restarts, refreshes: () => refreshes};
}

// One acknowledged input frame: a 4-byte big-endian sequence number, then the bytes.
const ackFrame = (seq: number, bytes: string) => [0, 0, 0, seq, ...enc(bytes)];

test('a handle over the adapter: spec, interleaved frames in order, bound, g and s', async () => {
  const f = harness();
  await f.adapter.transport.open();
  const seen: unknown[] = [];
  const observer = {current: () => true, opened: () => seen.push('opened'), closed: () => seen.push('closed'),
    bytes: (_: unknown, bytes: Uint8Array) => seen.push(['bytes', new TextDecoder().decode(bytes)]),
    replayGeometry: (_: unknown, size: unknown) => seen.push(['g', {...size as object}]),
    ptySize: (_: unknown, size: unknown) => seen.push(['s', {...size as object}]),
    protocol: (_: unknown, limited: boolean) => seen.push(['protocol', limited])};
  const handle = f.context.openTerminalHandle('alpha', {rows: 24, cols: 80, created: CREATED}, observer);
  const terminal = f.last();
  assert.deepEqual({...terminal.spec}, {name: 'alpha', rows: 24, cols: 80, created: CREATED, inputAck: null});
  assert.ok(Object.isFrozen(terminal.spec));
  assert.equal(handle.state, 'connecting');
  assert.throws(() => handle.queueInput(enc('early')), /terminal disconnected/);
  terminal.open();
  assert.equal(handle.state, 'open');
  assert.equal(handle.isBound('alpha', CREATED), false, 'an open channel is not identity proof');
  terminal.frame(JSON.stringify({t: 'bound', name: 'alpha', created: CREATED}));
  assert.equal(handle.isBound('alpha', CREATED), true);
  terminal.frame(JSON.stringify({t: 'g', rows: 30, cols: 90}));
  terminal.frame([...enc('replay')]);
  terminal.frame(JSON.stringify({t: 's', rows: 31, cols: 91, owner: 'other'}));
  terminal.frame([...enc('one')]);
  terminal.frame([...enc('two')]);
  terminal.frame(JSON.stringify({t: 'g', rows: 32, cols: 92}));
  terminal.frame([...enc('three')]);
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), ['opened', ['protocol', false], ['g', {rows: 30, cols: 90}],
    ['bytes', 'replay'], ['s', {rows: 31, cols: 91, owner: 'other'}], ['bytes', 'one'], ['bytes', 'two'],
    ['g', {rows: 32, cols: 92}], ['bytes', 'three']]);
  assert.equal(handle.isBound('alpha', CREATED), true, 'g and s keep the binding');
  terminal.frame(JSON.stringify({t: 'bound', name: 'alpha', created: CREATED}));
  assert.equal(handle.isBound('alpha', CREATED), false, 'a second bound revokes it');
  handle.queueInput(enc('typed'));
  assert.deepEqual(terminal.sent, [[...enc('typed')]]);
  handle.dispose();
  await flush();
  assert.equal(terminal.state, 'closed');
  assert.deepEqual(seen.at(-1), ['bytes', 'three'], 'a disposed handle reports no close');
});

test('events an adapter fires during openTerminal reach the handle in order once it is returned', async () => {
  const f = harness();
  const seen: string[] = [];
  let held: unknown = null;
  const transport = {openTerminal(_spec: unknown, events: {opened(): void; frame(data: unknown): void}) {
    let state = 'connecting';
    events.opened(); state = 'open';
    events.frame(JSON.stringify({t: 'bound', name: 'alpha', created: CREATED}));
    events.frame(enc('early').buffer);
    return {get state() { return state; }, send() {}, close() { state = 'closed'; }};
  }};
  f.context.meshContext = {transport};
  const handle = f.context.openTerminalHandle('alpha', {rows: 24, cols: 80, created: CREATED}, {
    current: (h: unknown) => h === held, opened: () => seen.push('opened'), closed() {},
    bytes: (_: unknown, bytes: Uint8Array) => seen.push(new TextDecoder().decode(bytes)), replayGeometry() {}});
  held = handle;
  assert.deepEqual(seen, [], 'nothing before the caller holds the handle');
  await flush();
  assert.deepEqual(seen, ['opened', 'early']);
  assert.equal(handle.isBound('alpha', CREATED), true);
});

test('v1 acknowledged input: a round trip through the adapter', async () => {
  const f = harness(['acknowledged_input_v1']);
  await f.attach();
  const terminal = f.last(), id = terminal.spec.inputAck?.version === 1 ? terminal.spec.inputAck.id : '';
  assert.deepEqual({...terminal.spec.inputAck}, {version: 1, created: CREATED, id});
  assert.match(id, /^a{32}_7_[0-9a-f]{32}$/);
  f.accept();
  terminal.frame(JSON.stringify({t: 'input_capability', created: CREATED, id, supported: true}));
  assert.equal(f.pane.inputAck.state, 'ready');
  assert.equal(f.pane.sendRaw(enc('ls\r'), true), true);
  assert.deepEqual(f.binary(terminal), [ackFrame(1, 'ls\r')]);
  assert.equal(f.pane.inputAck.state, 'sending');
  terminal.frame(JSON.stringify({t: 'input_ack', created: CREATED, id, seq: 1, input_ack: true}));
  assert.equal(f.pane.inputAck.state, 'ready');
  assert.equal(f.pane.inputAck.pendingBytes, 0);
  assert.throws(() => f.pane.conn.terminal.queueInput(enc('raw')), /input_ack_raw_disabled/);
});

test('v2 acknowledged input: a round trip through the adapter, then a resume through the same adapter', async () => {
  const f = harness(['acknowledged_input_v2']);
  await f.attach();
  const first = f.last();
  assert.deepEqual({...first.spec.inputAck}, {version: 2, mode: 'new', created: CREATED});
  f.accept(first);
  first.frame(JSON.stringify({t: 'input_capability', version: 2, supported: true, created: CREATED, slot: 3, generation: 5,
    actor_nonce: NONCE}));
  assert.equal(f.pane.inputAck.state, 'ready');
  assert.equal(f.pane.sendRaw(enc('pwd\r'), true), true);
  assert.deepEqual(f.binary(first), [ackFrame(1, 'pwd\r')]);
  assert.ok(f.text(first).some(frame => frame.t === 'h' && frame.slot === 3 && frame.generation === 5));
  first.frame(JSON.stringify({t: 'input_ack', version: 2, created: CREATED, slot: 3, generation: 5, seq: 1, input_ack: true}));
  assert.equal(f.pane.inputAck.state, 'ready');
  // The far end drops the channel: the UI reopens one, through the same adapter, as a resume of its actor.
  first.close();
  await flush();
  f.runDelay(800);
  await flush();
  const second = f.last();
  assert.notEqual(second, first);
  assert.deepEqual({...second.spec.inputAck}, {version: 2, mode: 'resume', created: CREATED, slot: 3, generation: 5, actorNonce: NONCE});
});

test('a send that throws leaves the input uncertain, and the reconnection resends nothing', async () => {
  const f = harness(['acknowledged_input_v1']);
  await f.attach();
  const first = f.last(), id = (first.spec.inputAck as {id: string}).id;
  f.accept(first);
  first.frame(JSON.stringify({t: 'input_capability', created: CREATED, id, supported: true}));
  first.failSend = frame => typeof frame !== 'string';
  f.pane.sendRaw(enc('rm x\r'), true);
  assert.deepEqual(f.binary(first), [], 'the throwing send recorded nothing');
  assert.equal(f.pane.inputAck.state, 'uncertain');
  first.close();
  await flush();
  f.runDelay(800);
  await flush();
  const second = f.last();
  assert.notEqual(second, first);
  f.accept(second);
  second.frame(JSON.stringify({t: 'input_capability', created: CREATED, id, supported: true}));
  await flush();
  assert.equal(f.pane.inputAck.state, 'uncertain');
  assert.equal(f.pane.inputAck.pendingBytes, enc('rm x\r').length, 'kept for the owner to decide');
  assert.deepEqual(f.binary(second), [], 'never resent by itself');
});

test('reconnection backs off through the same adapter; restarting notes the restart', async () => {
  const f = harness();
  await f.attach();
  const first = f.last();
  f.accept(first);
  assert.equal(f.states.at(-1)?.[0], '●');
  first.close('restarting');
  await flush();
  assert.equal(f.restarts(), 1, 'restarting is the server restarting');
  assert.deepEqual(f.states.at(-1), ['conn.disconnected', true]);
  f.runDelay(800);
  await flush();
  assert.equal(f.adapter.terminals.length, 2);
  // A channel that never opens: the next delay doubles, and the UI keeps the same adapter.
  f.last().close('closed');
  await flush();
  assert.equal(f.restarts(), 1);
  f.runDelay(1600);
  await flush();
  assert.equal(f.adapter.terminals.length, 3);
  f.accept();
  assert.equal(f.states.at(-1)?.[0], '●');
  assert.equal(f.refreshes(), 2, 'each close refreshes the listing before retrying');
});

test('a v2 channel that never opened is not a refusal; one that opened without a capability is', async () => {
  for (const opened of [false, true]) {
    const f = harness(['acknowledged_input_v2']);
    await f.attach();
    const terminal = f.last();
    if (opened) f.accept(terminal);
    terminal.close('closed');
    await flush();
    if (opened) {
      assert.equal(f.pane.conn.v2Refused, true);
      assert.deepEqual(f.states.at(-1), ['conn.inputUnavailable', true]);
      assert.deepEqual(f.delays().filter(delay => delay === 800), [], 'no retry after a refusal');
    } else {
      assert.notEqual(f.pane.conn.v2Refused, true);
      assert.deepEqual(f.states.at(-1), ['conn.disconnected', true]);
      assert.deepEqual(f.delays().filter(delay => delay === 800), [800]);
    }
  }
});

test('unavailable stops the retries, whether the channel or onUnavailable comes first', async () => {
  for (const terminalsFirst of [true, false]) {
    const f = harness();
    let heard = 0;
    f.adapter.transport.onUnavailable(() => { heard++; });
    await f.attach();
    f.accept();
    const refreshes = f.refreshes();
    f.adapter.becomeUnavailable('gone', {terminalsFirst});
    await flush();
    assert.equal(heard, 1);
    assert.equal(f.last().state, 'closed');
    assert.deepEqual(f.states.at(-1), ['conn.disconnected', true]);
    assert.equal(f.refreshes(), refreshes, 'no listing refresh');
    assert.deepEqual(f.delays().filter(delay => delay >= 800), [], 'no backoff timer');
    assert.equal(f.adapter.terminals.length, 1);
  }
});

// A channel closed as "unavailable" stops every new attachment at once, before onUnavailable has fired: a v2
// actor halted by that close neither reconnects by itself nor through a later attach.
test('after an unavailable close, no attachment starts even before onUnavailable', async () => {
  const f = harness(['acknowledged_input_v2']);
  let heard = 0;
  f.adapter.transport.onUnavailable(() => { heard++; });
  await f.attach();
  const terminal = f.last();
  f.accept(terminal);   // opened, and no input capability yet
  terminal.close('unavailable');
  await flush();
  assert.equal(heard, 0, 'the adapter has not reported itself unavailable yet');
  assert.equal(f.pane.inputAck.state, 'halted');
  assert.equal(f.pane.reconnectHaltedInput(), false, 'the halted actor does not reconnect');
  f.pane.attach('alpha');
  f.runFrames();
  await flush();
  for (const [id, timer] of [...f.timers]) { f.timers.delete(id); timer.callback(); }
  await flush();
  assert.equal(f.adapter.terminals.length, 1, 'no channel is opened after the transport is gone');
});

test('dispose() closes each channel with one "disposed" event before it returns', async () => {
  const f = harness();
  await f.attach();
  const terminal = f.last();
  f.accept(terminal);
  const refreshes = f.refreshes();
  f.adapter.transport.dispose();
  // Delivered before dispose() returned, once.
  assert.equal(terminal.state, 'closed');
  assert.deepEqual(terminal.given.filter(entry => entry.startsWith('closed')), ['closed disposed']);
  await flush();
  assert.deepEqual(terminal.given.filter(entry => entry.startsWith('closed')), ['closed disposed']);
  assert.deepEqual(f.states.at(-1), ['conn.disconnected', true]);
  assert.equal(f.refreshes(), refreshes);
  assert.deepEqual(f.delays().filter(delay => delay >= 800), []);
  assert.equal(f.pane.conn.terminal.isOpen(), false);
});

// The test adapter itself: a channel disposed in the same turn it was opened gives its one "disposed" event,
// and the queued onTerminal callback does not run on it.
test('the test adapter: dispose in the opening turn skips onTerminal and closes once as disposed', async () => {
  const seen: string[] = [];
  const adapter = createTestTransport({onTerminal: terminal => { seen.push('onTerminal'); terminal.open(); }});
  await adapter.transport.open();
  const closes: unknown[] = [];
  adapter.transport.openTerminal({name: 'a', rows: 2, cols: 2, created: null, inputAck: null},
    {opened: () => seen.push('opened'), frame: () => {}, closed: info => closes.push({...info})});
  adapter.transport.dispose();
  assert.deepEqual(closes, [{opened: false, code: 1000, reason: 'disposed'}], 'before dispose() returned');
  await flush();
  assert.deepEqual(seen, []);
  assert.equal(closes.length, 1);
});

test('the local adapter: URL encoding, send only while open, 1012 as restarting, dispose with one "disposed" event', () => {
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 0; sent: unknown[] = []; binaryType = '';
    onopen: (() => void) | null = null; onmessage: ((event: {data: unknown}) => void) | null = null;
    onclose: ((event?: {code: number}) => unknown) | null = null;
    readonly url: string;
    constructor(url: string) { this.url = url; sockets.push(this); }
    send(frame: unknown) { this.sent.push(frame); }   // a WebSocket that is closing drops a send silently
    close() { this.readyState = 2; }
  }
  const context = vm.createContext({WebSocket: FakeSocket, location: {protocol: 'https:', host: 'mesh.example'}});
  const start = APP.indexOf('function localTerminalSocketReady('), end = APP.indexOf('class Pane {', start);
  vm.runInContext(APP.slice(start, end), context);
  const given: unknown[] = [];
  const events = {opened: () => given.push('opened'), frame: (data: unknown) => given.push(['frame', data]),
    closed: (info: unknown) => given.push(['closed', {...info as object}])};
  const resume = {version: 2, mode: 'resume', created: 7, slot: 3, generation: 5, actorNonce: NONCE};
  const channel = context.localOpenTerminal({name: 'a b', rows: 30, cols: 100, created: 7, inputAck: resume}, events);
  const socket = sockets[0]!;
  assert.equal(socket.url, 'wss://mesh.example/ws/a%20b?rows=30&cols=100&replay_geometry=1&pty_size=1&created=7' +
    `&input_ack=2&input_ack_mode=resume&input_ack_created=7&input_ack_slot=3&input_ack_generation=5&input_ack_nonce=${NONCE}`);
  assert.equal(socket.binaryType, 'arraybuffer');
  context.localOpenTerminal({name: 'b', rows: 2, cols: 3, created: null, inputAck: {version: 1, created: 9, id: 'x/y'}}, events);
  assert.equal(sockets[1]!.url, 'wss://mesh.example/ws/b?rows=2&cols=3&replay_geometry=1&pty_size=1&input_ack=1&input_ack_created=9&input_ack_id=x%2Fy');
  assert.equal(channel.state, 'connecting');
  assert.throws(() => channel.send('h'), /not-open/);
  socket.readyState = 1; socket.onopen!();
  channel.send('h');
  socket.onmessage!({data: 'text'});
  assert.equal(channel.state, 'open');
  channel.close();
  assert.equal(channel.state, 'closing');
  assert.throws(() => channel.send('late'), /not-open/, 'never handed to a closing socket');
  assert.deepEqual(socket.sent, ['h']);
  socket.readyState = 3;
  socket.onclose!({code: 1012});
  socket.onclose!({code: 1000});
  assert.deepEqual(given, ['opened', ['frame', 'text'], ['closed', {opened: true, code: 1012, reason: 'restarting'}]]);
  // dispose(): the second channel closes with its one "disposed" event, before dispose returns; the socket's
  // own events are silenced, and the first channel, already closed, gives none.
  const second = sockets[1]!;
  context.localTerminalsDispose();
  assert.equal(second.readyState, 2, 'closed by dispose');
  assert.equal(second.onclose, null);
  assert.equal(second.onmessage, null);
  assert.deepEqual(given.slice(3), [['closed', {opened: false, code: 1000, reason: 'disposed'}]]);
  context.localTerminalsDispose();
  assert.equal(given.length, 4, 'exactly once');
});

test('an early event whose observer throws holds back neither the next ones nor later events', async () => {
  const f = harness();
  const seen: string[] = [];
  let events!: {frame(data: unknown): void}, held: unknown = null;
  f.context.meshContext = {transport: {openTerminal(_spec: unknown, given: {opened(): void; frame(data: unknown): void}) {
    events = given;
    given.opened();
    given.frame(enc('early').buffer);
    return {state: 'open', send() {}, close() {}};
  }}};
  f.context.console = {error: (_: string, error: Error) => { if (/observer failure/.test(String(error))) seen.push('logged'); }};
  const handle = f.context.openTerminalHandle('alpha', {rows: 24, cols: 80, created: null}, {
    current: (h: unknown) => h === held, opened: () => { throw new Error('observer failure'); }, closed() {},
    bytes: (_: unknown, bytes: Uint8Array) => seen.push(new TextDecoder().decode(bytes)), replayGeometry() {}});
  held = handle;
  await flush();
  assert.deepEqual(seen, ['logged', 'early']);
  events.frame(enc('later').buffer);
  assert.deepEqual(seen, ['logged', 'early', 'later'], 'delivered at once, not queued');
});

const BLOCKS = {terminalMode: 'output-only', terminalHistory: 'blocks'} as const;
const HISTORY_END_TIMEOUT_MS = 15_000;

test('interactive blocks keep acknowledged human input behind the full history', async () => {
  const f = harness(['acknowledged_input_v1'], {terminalMode: 'interactive', terminalHistory: 'blocks'});
  await f.attach();
  const terminal = f.last();
  const id = terminal.spec.inputAck?.version === 1 ? terminal.spec.inputAck.id : '';
  terminal.open();
  terminal.frame(JSON.stringify({t: 'bound', name: 'alpha', created: CREATED}));
  terminal.frame(JSON.stringify({t: 'input_capability', created: CREATED, id, supported: true}));
  assert.equal(f.pane.conn.history, 'loading');
  terminal.frame(enc('FIRST;'));
  assert.equal(f.pane.conn.replaying, true, 'the first block cannot release input');
  assert.equal(f.pane.sendRaw(enc('typed\r'), true), true);
  assert.deepEqual(f.binary(terminal), [], 'input remains held until history_end');
  terminal.frame(enc('SECOND;'));
  assert.deepEqual(f.binary(terminal), [], 'later blocks cannot release input');
  terminal.historyEnd();
  assert.equal(f.pane.conn.history, 'complete');
  assert.equal(f.pane.conn.replaying, false);
  assert.deepEqual(f.binary(terminal), [ackFrame(1, 'typed\r')], 'held input is sent once after replay');
  assert.ok(f.output.join('').endsWith('FIRST;SECOND;'));
});

test('interactive blocks release held input once after an incomplete-history timeout', async () => {
  const f = harness(['acknowledged_input_v1'], {terminalMode: 'interactive', terminalHistory: 'blocks'});
  await f.attach();
  const terminal = f.last();
  const id = terminal.spec.inputAck?.version === 1 ? terminal.spec.inputAck.id : '';
  terminal.open();
  terminal.frame(JSON.stringify({t: 'bound', name: 'alpha', created: CREATED}));
  terminal.frame(JSON.stringify({t: 'input_capability', created: CREATED, id, supported: true}));
  terminal.frame(enc('PART;'));
  assert.equal(f.pane.sendRaw(enc('held\r'), true), true);
  assert.deepEqual(f.binary(terminal), []);
  f.runDelay(HISTORY_END_TIMEOUT_MS);
  assert.equal(f.pane.conn.history, 'incomplete');
  assert.deepEqual(f.binary(terminal), [ackFrame(1, 'held\r')]);
  terminal.historyEnd(); // A late marker must not release the input a second time.
  assert.deepEqual(f.binary(terminal), [ackFrame(1, 'held\r')]);
});

test('output-only history in 0, 1 and N blocks, with and without live output, ends at the marker', async () => {
  for (const count of [0, 1, 3]) for (const live of [false, true]) {
    const label = `${count} blocks${live ? ' and live output' : ''}`;
    const f = harness([], BLOCKS);
    await f.attach();
    const terminal = f.last();
    assert.equal(terminal.spec.mode, 'output-only');
    terminal.open();   // no bound frame: an output-only adapter fabricates none
    assert.deepEqual(f.states.at(-1), ['conn.historyLoading', undefined], label);
    assert.equal(f.pane.conn.history, 'loading');
    assert.ok(f.delays().includes(HISTORY_END_TIMEOUT_MS), 'the wait for the marker is bounded');
    const before = f.output.length;
    // The replay's reset and geometry: entered once, at the first block, and left only at the marker.
    const geometry: string[] = [];
    f.pane.enterReplayGeometry = () => geometry.push('enter');
    f.pane.leaveReplayGeometry = () => geometry.push('leave');
    for (let i = 1; i <= count; i++) {
      terminal.frame(enc(`BLOCK${i};`));
      assert.equal(f.pane.conn.history, 'loading', `${label}: a block does not end the history`);
      assert.equal(f.pane.conn.replaying, true, `${label}: the replay lasts until the marker`);
      assert.deepEqual(geometry, ['enter'], `${label}: one replay geometry for every block`);
    }
    terminal.historyEnd();
    assert.deepEqual(geometry, ['enter', 'leave'], `${label}: the geometry is left at the marker`);
    const written = f.output.slice(before).join('');
    const prefix = written.split('BLOCK1;')[0]!;
    assert.ok(prefix.length > 0 && !prefix.includes('BLOCK'), `${label}: the replay starts with its reset`);
    assert.equal(written.split(prefix).length - 1, 1, `${label}: one reset, before the first block`);
    assert.equal(f.pane.conn.history, 'complete', label);
    assert.equal(f.pane.conn.replaying, false, label);
    assert.equal(f.pane.conn.replayed, true, `${label}: an empty history is a replay boundary too`);
    assert.deepEqual(f.states.at(-1), ['●', undefined], `${label}: idle, not waiting for history`);
    assert.ok(!f.delays().includes(HISTORY_END_TIMEOUT_MS), 'the bound is cleared');
    if (live) terminal.frame(enc('LIVE;'));
    const shown = f.output.slice(before).join('');
    const expected = Array.from({length: count}, (_, i) => `BLOCK${i + 1};`).join('') + (live ? 'LIVE;' : '');
    assert.ok(shown.endsWith(expected), `${label}: blocks in order, then live output: ${JSON.stringify(shown)}`);
    assert.equal(f.pane.conn.history, 'complete');
    assert.deepEqual(terminal.sent, [], `${label}: no command at open, during or after the history`);
  }
});

test('a blocks channel whose marker never comes ends its history at the bound and keeps live output', async () => {
  const f = harness([], BLOCKS);
  await f.attach();
  const terminal = f.last();
  terminal.open();
  terminal.frame(enc('PART;'));
  f.runDelay(HISTORY_END_TIMEOUT_MS);
  assert.equal(f.pane.conn.history, 'incomplete');
  assert.equal(f.pane.conn.replaying, false);
  assert.deepEqual(f.states.at(-1), ['conn.historyIncomplete', undefined], 'a plain status, not an error');
  terminal.frame(enc('AFTER;'));
  terminal.historyEnd();   // late: ignored
  terminal.frame(enc('MORE;'));
  assert.ok(f.output.join('').endsWith('PART;AFTER;MORE;'));
  assert.deepEqual(f.states.at(-1), ['conn.historyIncomplete', undefined]);
  assert.deepEqual(terminal.sent, []);
});

test('a silent blocks channel stays loading until the bound, then shows an empty, idle terminal', async () => {
  const f = harness([], BLOCKS);
  await f.attach();
  const terminal = f.last();
  terminal.open();
  assert.equal(f.pane.conn.replayed, undefined);
  f.runDelay(HISTORY_END_TIMEOUT_MS);
  assert.equal(f.pane.conn.replayed, true, 'the pane is reset as for an empty history');
  assert.equal(f.pane.conn.history, 'incomplete');
  assert.deepEqual(terminal.sent, []);
});

test('a close during the history drops it, and the next channel loads its own', async () => {
  const f = harness([], BLOCKS);
  await f.attach();
  const first = f.last();
  first.open();
  first.frame(enc('CUT;'));
  first.close('closed');
  await flush();
  assert.equal(f.pane.conn.history, null);
  assert.equal(f.pane.conn.replaying, false);
  assert.ok(!f.delays().includes(HISTORY_END_TIMEOUT_MS), 'no bound left for a closed channel');
  f.runDelay(800);
  await flush();
  const second = f.last();
  assert.notEqual(second, first);
  second.open();
  assert.equal(f.pane.conn.history, 'loading');
  second.frame(enc('AGAIN;'));
  second.historyEnd();
  assert.equal(f.pane.conn.history, 'complete');
  assert.deepEqual(f.states.at(-1), ['●', undefined]);
  assert.deepEqual([first.sent, second.sent], [[], []]);
});

test('without blocks, the first binary frame is the whole history and a history_end frame means nothing', async () => {
  for (const options of [{}, {terminalMode: 'output-only'}, {terminalMode: 'output-only', terminalHistory: 'first-frame'}] as const) {
    const f = harness([], options);
    await f.attach();
    const terminal = f.last();
    terminal.open();
    assert.equal(f.states.at(-1)?.[0], '●');
    assert.equal(f.pane.conn.history, undefined);
    terminal.frame(enc('REPLAY;'));
    assert.equal(f.pane.conn.replaying, false, 'the first frame was the whole replay');
    const binding = f.pane.conn.terminal.isBound('alpha', CREATED);
    terminal.historyEnd();
    terminal.frame(enc('LIVE;'));
    assert.ok(f.output.join('').endsWith('REPLAY;LIVE;'));
    assert.equal(f.pane.conn.history, undefined);
    assert.equal(f.states.at(-1)?.[0], '●');
    assert.equal(f.pane.conn.terminal.isBound('alpha', CREATED), binding);
  }
});
