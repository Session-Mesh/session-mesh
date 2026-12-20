// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createReadOnlyRemoteTransport} from '../static/readonly-remote-transport.ts';
import {createRunnerOutputSource, isExactRunnerSession} from '../static/runner-output-source.ts';

class Channel extends EventTarget {
  label = 'terminal-output'; ordered = true; maxRetransmits = null; maxPacketLifeTime = null;
  binaryType = 'blob'; readyState: RTCDataChannelState = 'open';
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { if (this.readyState !== 'closed') { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); } }
  emit(data: string | ArrayBuffer) { this.dispatchEvent(new MessageEvent('message', {data})); }
}
const session = {name: 'exact-session', created: 123.456};
const inventory = JSON.stringify({v: 2, t: 'inventory', sessions: [session]});
const chooseExact = async (sessions: readonly {name: string; created: number}[]) =>
  sessions.find(row => row.name === session.name && row.created === session.created) ?? null;
const channelAsRtc = (value: Channel) => value as unknown as RTCDataChannel;

test('session creation references allow fractional finite seconds and reject non-finite values', () => {
  assert.equal(isExactRunnerSession(session), true);
  assert.equal(isExactRunnerSession({...session, created: Number.POSITIVE_INFINITY}), false);
  assert.equal(isExactRunnerSession({...session, created: Number.NaN}), false);
});

test('native tab characters remain valid exact session names', () => {
  assert.equal(isExactRunnerSession({name: 'agent\twork', created: 1}), true);
  assert.equal(isExactRunnerSession({name: 'agent\u0085work', created: 1}), true);
  assert.equal(isExactRunnerSession({name: 'agent\nwork', created: 1}), true);
  assert.equal(isExactRunnerSession({name: 'agent\u0000work', created: 1}), false);
});

test('disposing an attached terminal emits one synchronous disposed close event', async () => {
  const channel = new Channel(), events: string[] = [];
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'legacy-exact', session},
    async () => new Response());
  const transport = createReadOnlyRemoteTransport(source);
  channel.emit('{"t":"history_end"}');
  await transport.open();
  transport.openTerminal({name: session.name, created: session.created, mode: 'output-only',
    inputAck: null, rows: 24, cols: 80}, {
    opened() { events.push('opened'); }, frame() {},
    closed(value) { events.push(`closed:${value.reason}`); },
  });
  await Promise.resolve();
  transport.dispose();
  transport.dispose();
  assert.deepEqual(events, ['opened', 'closed:disposed']);
});

test('peer failure reports terminal closure and unavailability before cleanup', async () => {
  const channel = new Channel(), events: string[] = [];
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'legacy-exact', session},
    async () => new Response());
  const transport = createReadOnlyRemoteTransport(source);
  transport.onUnavailable(reason => events.push(`unavailable:${reason}`));
  channel.emit('{"t":"history_end"}');
  await transport.open();
  transport.openTerminal({name: session.name, created: session.created, mode: 'output-only',
    inputAck: null, rows: 24, cols: 80}, {
    opened() { events.push('opened'); }, frame() {},
    closed(value) { events.push(`closed:${value.reason}`); },
  });
  await Promise.resolve();
  source.reportUnavailable('runner_peer_closed');
  transport.dispose();
  assert.deepEqual(events, ['opened', 'closed:unavailable', 'unavailable:runner_peer_closed']);
});

test('late availability subscribers can unsubscribe before queued notification', async () => {
  const channel = new Channel(), events: string[] = [];
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'legacy-exact', session},
    async () => new Response());
  channel.close();
  const unsubscribe = source.onUnavailable(reason => events.push(reason));
  unsubscribe();
  await Promise.resolve();
  assert.deepEqual(events, []);
});

test('terminal host and Account state both receive a follow failure', () => {
  const channel = new Channel(), events: string[] = [];
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'legacy-exact', session},
    async () => new Response());
  source.onUnavailable(reason => events.push(`host:${reason}`));
  source.onUnavailable(reason => events.push(`account:${reason}`));
  source.reportUnavailable('runner_follow_failed');
  assert.deepEqual(events, ['host:runner_follow_failed', 'account:runner_follow_failed']);
  source.dispose();
});

test('one ordered channel replays bounded history and live frames for the exact incarnation', async () => {
  const channel = new Channel(), received: string[] = [];
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'inventory-v2',
    chooseSession: chooseExact, signal: new AbortController().signal}, async () => Response.json({mesh: []}));
  const transport = createReadOnlyRemoteTransport(source);
  transport.onUnavailable(reason => received.push(`unavailable:${reason}`));
  channel.emit(inventory);
  await Promise.resolve();
  channel.emit(new Uint8Array([65]).buffer);
  assert.deepEqual(channel.sent, [JSON.stringify({v: 2, t: 'select', ...session})]);
  channel.emit('{"v":2,"t":"history_end"}');
  assert.deepEqual(await source.ready, session);
  await transport.open();
  assert.equal((await transport.request('/api/sessions')).status, 200);
  assert.throws(() => transport.openTerminal({name: session.name, created: 124, mode: 'output-only',
    inputAck: null, rows: 24, cols: 80}, {opened() {}, frame() {}, closed() {}}), TypeError);
  const attached = transport.openTerminal({name: session.name, created: session.created,
    mode: 'output-only', inputAck: null, rows: 24, cols: 80}, {
    opened() { received.push('open'); },
    frame(data) { received.push(typeof data === 'string' ? data : new TextDecoder().decode(data)); },
    closed(value) { received.push(`closed:${value.reason}`); },
  });
  assert.deepEqual(received, [], 'callbacks do not fire inside openTerminal');
  await Promise.resolve();
  channel.emit(new Uint8Array([66]).buffer);
  assert.deepEqual(received, ['open', 'A', '{"t":"history_end"}', 'B']);
  assert.throws(() => attached.send('input'), /remote_terminal_input_refused/);
  await assert.rejects(transport.request('/api/sessions', {method: 'POST'}), /remote_write_refused/);
  channel.close();
  assert.deepEqual(received.slice(-2), ['closed:unavailable', 'unavailable:runner_channel_closed']);
  transport.dispose();
});

test('unreliable channels, unknown messages and oversized pre-attachment output fail closed', async () => {
  const unreliable = new Channel(); unreliable.ordered = false;
  assert.throws(() => createRunnerOutputSource(channelAsRtc(unreliable), {protocol: 'inventory-v2',
    chooseSession: chooseExact, signal: new AbortController().signal}, async () => new Response()), TypeError);
  const unknown = new Channel();
  const source = createRunnerOutputSource(channelAsRtc(unknown), {protocol: 'inventory-v2',
    chooseSession: chooseExact, signal: new AbortController().signal}, async () => new Response());
  const events: string[] = [];
  source.onUnavailable(reason => events.push(reason));
  unknown.emit('terminal text masquerading as control');
  assert.deepEqual(events, ['runner_channel_closed']);
  assert.equal(unknown.readyState, 'closed');
  await assert.rejects(source.open());

  const overflow = new Channel();
  const big = createRunnerOutputSource(channelAsRtc(overflow), {protocol: 'inventory-v2',
    chooseSession: chooseExact, signal: new AbortController().signal}, async () => new Response());
  overflow.emit(inventory);
  await Promise.resolve();
  overflow.emit(new ArrayBuffer(64 * 1024));
  overflow.emit('{"v":2,"t":"history_end"}');
  await big.ready;
  for (let i = 0; i < 130 && overflow.readyState === 'open'; i++)
    overflow.emit(new ArrayBuffer(64 * 1024));
  assert.equal(overflow.readyState, 'closed');
  await assert.rejects(big.open());
});

test('v2 selection becomes ready only after the runner confirms history end', async () => {
  const channel = new Channel();
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'inventory-v2',
    chooseSession: chooseExact, signal: new AbortController().signal}, async () => new Response());
  let ready = false;
  void source.ready.then(() => { ready = true; });
  channel.emit(inventory);
  await Promise.resolve();
  assert.equal(ready, false);
  channel.emit(new Uint8Array([1]).buffer);
  await Promise.resolve();
  assert.equal(ready, false);
  channel.emit('{"v":2,"t":"history_end"}');
  await source.ready;
  assert.equal(ready, true);
  source.dispose();
});

test('terminal close callback failure still cleans up the source', async () => {
  const channel = new Channel();
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'legacy-exact', session},
    async () => new Response());
  source.openTerminal({name: session.name, created: session.created, mode: 'output-only',
    inputAck: null, rows: 24, cols: 80}, {opened() {}, frame() {}, closed() { throw new Error('terminal failure'); }});
  await Promise.resolve();
  assert.throws(() => source.dispose(), /terminal failure/);
  assert.equal(channel.readyState, 'closed');
  assert.doesNotThrow(() => source.dispose());
});

test('explicit legacy compatibility preserves one preselected exact session without inventory fallback', async () => {
  const channel = new Channel();
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'legacy-exact', session},
    async () => new Response());
  channel.emit('{"t":"history_end"}');
  assert.deepEqual(await source.ready, session);
  assert.deepEqual(channel.sent, [], 'legacy mode does not request or silently fall back through v2');
  assert.equal(channel.readyState, 'open');
  channel.emit('{"v":2,"t":"inventory","sessions":[]}');
  assert.equal(channel.readyState, 'closed', 'v2 inventory is not accepted in legacy mode');
});

test('v2 inventory rejects extra fields, duplicate pairs, invalid timestamps and oversized lists', async () => {
  const invalid = [
    {v: 2, t: 'inventory', sessions: [{...session, extra: true}]},
    {v: 2, t: 'inventory', sessions: [session, session]},
    {v: 2, t: 'inventory', sessions: [{name: 'bad-created', created: 0}]},
    {v: 2, t: 'inventory', sessions: [{name: 'bad-created', created: -0.5}]},
    {v: 2, t: 'inventory', sessions: Array.from({length: 257}, (_, created) => ({name: `s${created}`, created: created + 1}))},
    {v: 2, t: 'inventory', sessions: [{name: 'é'.repeat(65), created: 1}]},
    {v: 3, t: 'workspace', sessions: [session], display: []},
    {v: 3, t: 'workspace', sessions: [session], display: [{label: 'bad'}]},
  ];
  for (const value of invalid) {
    const channel = new Channel();
    let chooserCalled = false;
    const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'inventory-v2',
      chooseSession: async sessions => { chooserCalled = true; return chooseExact(sessions); },
      signal: new AbortController().signal}, async () => new Response());
    channel.emit(JSON.stringify(value));
    assert.equal(channel.readyState, 'closed');
    await assert.rejects(source.ready);
    assert.equal(chooserCalled, false, 'invalid inventories cannot reach the session chooser');
    assert.deepEqual(channel.sent, []);
  }
});

test('v2 select is sent only for a pair that appears in the peer inventory', async () => {
  const channel = new Channel();
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'inventory-v2',
    chooseSession: async () => ({name: 'invented', created: 999}), signal: new AbortController().signal},
  async () => new Response());
  channel.emit(inventory);
  await assert.rejects(source.ready);
  assert.equal(channel.readyState, 'closed');
  assert.deepEqual(channel.sent, []);
});

test('workspace decorations never become selection authority', async () => {
  const channel = new Channel();
  const display = {label: 'Example', folder: 'Review', directory: 'src', agent: 'cli', project: 'App', pinned: true, rank: 1};
  const source = createRunnerOutputSource(channelAsRtc(channel), {protocol: 'inventory-v2',
    chooseSession: async rows => {
      assert.deepEqual(rows, [{...session, display}]);
      return {name: rows[0]!.name, created: rows[0]!.created};
    }, signal: new AbortController().signal}, async () => new Response());
  channel.emit(JSON.stringify({v: 3, t: 'workspace', sessions: [session], display: [display]}));
  await Promise.resolve();
  assert.deepEqual(channel.sent, [JSON.stringify({v: 2, t: 'select', ...session})]);
  channel.emit('{"v":2,"t":"history_end"}');
  assert.deepEqual(await source.ready, session);
  channel.close();
});
