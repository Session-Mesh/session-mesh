// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {RTCDataChannel} from 'werift';
import {closeDataChannelGracefully, completedManagedObservation} from '../backend/readonly-runner/channel-lifecycle.ts';

test('managed observation treats peer close as completion only after history, never a PTY failure', () => {
  const peerClose = new Error('data_channel_closed');
  assert.equal(completedManagedObservation(peerClose, true, true), true);
  assert.equal(completedManagedObservation(new Error('data_channel_unavailable'), true, true), true);
  assert.equal(completedManagedObservation(peerClose, true, false), false, 'pre-handshake close stays an error');
  assert.equal(completedManagedObservation(peerClose, false, true), false, 'a PTY failure cannot imply peer close');
  assert.equal(completedManagedObservation(new Error('pty_stream_ended'), true, true), false);
  assert.equal(completedManagedObservation(new Error('pty_frame_too_large'), true, true), false);
  assert.equal(completedManagedObservation(new Error('data_channel_drain_timeout'), true, true), false);
});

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
