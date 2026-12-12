// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {RTCDataChannel} from 'werift';
import {closeDataChannelGracefully} from '../backend/readonly-runner/channel-lifecycle.ts';

test('successful shutdown waits for data-channel close before peer close', async () => {
  const events: string[] = [];
  const channel = {
    readyState: 'open',
    onclose: null as (() => void) | null,
    close() {
      events.push('channel.close');
      setTimeout(() => {
        this.readyState = 'closed';
        this.onclose?.();
      }, 5);
    },
  } as unknown as RTCDataChannel;
  await closeDataChannelGracefully(channel);
  events.push('peer.close');
  assert.deepEqual(events, ['channel.close', 'peer.close']);
  assert.equal(channel.readyState, 'closed');
});

test('successful shutdown drains queued final output before closing the data channel', async () => {
  const events: string[] = [];
  const channel = {
    readyState: 'open',
    bufferedAmount: 12,
    onclose: null as (() => void) | null,
    close() {
      assert.equal(this.bufferedAmount, 0, 'close must wait for the final queued frame');
      events.push('channel.close');
      setTimeout(() => {
        this.readyState = 'closed';
        this.onclose?.();
      }, 5);
    },
  } as unknown as RTCDataChannel;
  setTimeout(() => {
    events.push('final-frame-drained');
    (channel as unknown as {bufferedAmount: number}).bufferedAmount = 0;
  }, 15);
  await closeDataChannelGracefully(channel);
  events.push('peer.close');
  assert.deepEqual(events, ['final-frame-drained', 'channel.close', 'peer.close']);
});
