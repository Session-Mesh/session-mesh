// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PassThrough} from 'node:stream';
import type {Socket} from 'node:net';
import {PtyFrameReader} from '../backend/readonly-runner/frame-reader.ts';
import type {RTCDataChannel} from 'werift';
import {sendBounded, watchPeerLoss, completedObservationAbort, closeDataChannelGracefully, completedManagedObservation} from '../backend/readonly-runner/channel-lifecycle.ts';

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

function vanishingPeer(bufferedAmount: number) {
  const peer = {connectionState: 'connected' as 'connected' | 'failed', onconnectionstatechange() {}};
  const wire = {
    readyState: 'open', bufferedAmount, onclose: null, sends: 0,
    send() { this.sends++; },
    close() { this.readyState = 'closing'; }, // No SCTP close acknowledgement.
  };
  const lost = watchPeerLoss(peer, wire, true)!;
  return {wire, channel: wire as unknown as RTCDataChannel, lost,
    disconnect() { peer.connectionState = 'failed'; peer.onconnectionstatechange(); }};
}

test('confirmed peer loss while live PTY output drains completes only after history', async () => {
  const {channel, wire, lost, disconnect} = vanishingPeer(512 * 1024);
  const signal = AbortSignal.any([new AbortController().signal, lost]);
  const socket = new PassThrough() as unknown as Socket;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 16,
    bufferedBytes: 32, pauseAtBytes: 24});
  const unbind = reader.bindAbort(signal);
  const sending = sendBounded(channel, Buffer.alloc(32768), reader);
  assert.equal(wire.sends, 1);
  disconnect();
  unbind(); socket.destroy();
  await assert.rejects(sending, error => {
    assert.equal(completedObservationAbort(signal, error, false), false);
    assert.equal(completedObservationAbort(signal, error, true), true);
    assert.equal(completedObservationAbort(signal, new Error('pty_stream_ended'), true), false);
    assert.equal(completedObservationAbort(signal, new Error('data_channel_backpressure_timeout'), true), false);
    return true;
  });
  assert.equal(wire.sends, 1);
});

for (const buffered of [0, 100]) {
  test('peer loss releases graceful shutdown with buffered bytes ' + buffered, async () => {
    const {channel, wire, lost, disconnect} = vanishingPeer(buffered);
    const closing = closeDataChannelGracefully(channel, 100, lost);
    disconnect();
    await closing;
    assert.equal(wire.onclose, null);
  });
}

test('a PTY failure before peer loss is preserved while live output drains', async () => {
  const {channel, lost, disconnect} = vanishingPeer(512 * 1024);
  const socket = new PassThrough() as unknown as Socket;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 16,
    bufferedBytes: 32, pauseAtBytes: 24});
  const unbind = reader.bindAbort(lost);
  try {
    const sending = sendBounded(channel, Buffer.alloc(32768), reader);
    const failure = new Error('pty_socket_failed');
    socket.emit('error', failure);
    disconnect();
    await assert.rejects(sending, error => error === failure);
  } finally { unbind(); socket.destroy(); }
});
