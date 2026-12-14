// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {createRunnerOutputSource} from '../static/runner-output-source.ts';
import {createRunnerInteractiveControl} from '../static/runner-interactive-v3.ts';

class Channel extends EventTarget {
  label = 'terminal-output'; ordered = true; maxRetransmits = null; maxPacketLifeTime = null;
  binaryType = 'blob'; readyState: RTCDataChannelState = 'open';
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { if (this.readyState !== 'closed') { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); } }
  emit(data: string | ArrayBuffer) { this.dispatchEvent(new MessageEvent('message', {data})); }
}
const session = {name: 'exact-session', created: 123};
const asRtc = (channel: Channel) => channel as unknown as RTCDataChannel;

test('one verified channel owns PTY output and interactive replies without duplicate frames', async () => {
  const channel = new Channel(), output: string[] = [];
  const source = createRunnerOutputSource(asRtc(channel), {protocol: 'inventory-v2',
    chooseSession: async () => session, signal: new AbortController().signal},
  async () => { throw new Error('scoped request unsupported'); });
  channel.emit(JSON.stringify({v: 2, t: 'inventory', sessions: [session]}));
  await Promise.resolve();
  channel.emit(new Uint8Array([65]).buffer);
  const control = createRunnerInteractiveControl(asRtc(channel), session, new AbortController().signal);
  source.attachControl(control);
  const granted = control.request();
  channel.emit(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  assert.equal(await granted, true);
  channel.emit('{"v":2,"t":"history_end"}');
  await source.ready;
  source.openTerminal({name: session.name, created: session.created, mode: 'output-only',
    inputAck: null, rows: 24, cols: 80}, {opened() { output.push('opened'); },
    frame(data) { output.push(typeof data === 'string' ? data : new TextDecoder().decode(data)); },
    closed() { output.push('closed'); }});
  await Promise.resolve();
  const input = control.input(new Uint8Array([66]));
  channel.emit(JSON.stringify({v: 3, t: 'input_ack', seq: 1, accepted: true}));
  assert.equal(await input, true);
  channel.emit(new Uint8Array([67]).buffer);
  assert.deepEqual(output, ['opened', 'A', '{"t":"history_end"}', 'C']);
  assert.deepEqual(channel.sent.map(value => JSON.parse(value).t), ['select', 'interactive_request', 'input']);
  channel.close();
  assert.equal(control.state, 'closed');
  assert.equal(output.at(-1), 'closed');
});

test('v3 control reply before explicit attachment fails closed', async () => {
  const channel = new Channel();
  const source = createRunnerOutputSource(asRtc(channel), {protocol: 'inventory-v2',
    chooseSession: async () => session, signal: new AbortController().signal}, async () => new Response());
  channel.emit(JSON.stringify({v: 2, t: 'inventory', sessions: [session]}));
  await Promise.resolve();
  channel.emit(new Uint8Array([65]).buffer);
  channel.emit('{"v":2,"t":"history_end"}');
  await source.ready;
  channel.emit(JSON.stringify({v: 3, t: 'interactive_granted', ...session}));
  assert.equal(channel.readyState, 'closed');
});
