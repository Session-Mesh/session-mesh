// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createReadOnlyRemoteTransport} from '../static/readonly-remote-transport.ts';
import {createRunnerOutputSource} from '../static/runner-output-source.ts';

class Channel extends EventTarget {
  label = 'terminal-output'; ordered = true; maxRetransmits = null; maxPacketLifeTime = null;
  binaryType = 'blob'; readyState: RTCDataChannelState = 'open';
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { if (this.readyState !== 'closed') { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); } }
  emit(data: string | ArrayBuffer) { this.dispatchEvent(new MessageEvent('message', {data})); }
}
const session = {name: 'exact-session', created: 123};
const inventory = JSON.stringify({v: 2, t: 'inventory', sessions: [session]});
const chooseExact = async (sessions: readonly {name: string; created: number}[]) =>
  sessions.find(row => row.name === session.name && row.created === session.created) ?? null;
const channelAsRtc = (value: Channel) => value as unknown as RTCDataChannel;

test('one ordered channel replays bounded history and live frames for the exact incarnation', async () => {
  const channel = new Channel(), received: string[] = [];
  const source = createRunnerOutputSource(channelAsRtc(channel), chooseExact,
    async () => Response.json({mesh: []}), new AbortController().signal);
  const transport = createReadOnlyRemoteTransport(source);
  transport.onUnavailable(reason => received.push(`unavailable:${reason}`));
  channel.emit(inventory);
  assert.deepEqual(await source.ready, session);
  assert.deepEqual(channel.sent, [JSON.stringify({v: 2, t: 'select', ...session})]);
  channel.emit(new Uint8Array([65]).buffer);
  channel.emit('{"v":2,"t":"history_end"}');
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
  assert.deepEqual(received, ['open', 'A', '{"v":2,"t":"history_end"}', 'B']);
  assert.throws(() => attached.send('input'), /remote_terminal_input_refused/);
  await assert.rejects(transport.request('/api/sessions', {method: 'POST'}), /remote_write_refused/);
  channel.close();
  assert.deepEqual(received.slice(-2), ['closed:unavailable', 'unavailable:runner_channel_closed']);
  transport.dispose();
});

test('unreliable channels, unknown messages and oversized pre-attachment output fail closed', async () => {
  const unreliable = new Channel(); unreliable.ordered = false;
  assert.throws(() => createRunnerOutputSource(channelAsRtc(unreliable), chooseExact,
    async () => new Response(), new AbortController().signal), TypeError);
  const unknown = new Channel();
  const source = createRunnerOutputSource(channelAsRtc(unknown), chooseExact,
    async () => new Response(), new AbortController().signal);
  const events: string[] = [];
  source.onUnavailable(reason => events.push(reason));
  unknown.emit('terminal text masquerading as control');
  assert.deepEqual(events, ['runner_channel_closed']);
  assert.equal(unknown.readyState, 'closed');
  await assert.rejects(source.open());

  const overflow = new Channel();
  const big = createRunnerOutputSource(channelAsRtc(overflow), chooseExact,
    async () => new Response(), new AbortController().signal);
  overflow.emit(inventory);
  await big.ready;
  for (let i = 0; i < 130 && overflow.readyState === 'open'; i++)
    overflow.emit(new ArrayBuffer(64 * 1024));
  assert.equal(overflow.readyState, 'closed');
  await assert.rejects(big.open());
});
