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

test('persistent runner tolerates a temporary handoff but never extends failed ICE', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const outcome of ['failed', 'connected', 'disconnected', 'iceRecovered'] as const) {
    const peer = {connectionState: 'disconnected' as 'disconnected' | 'connected' | 'failed',
      iceConnectionState: 'disconnected' as 'disconnected' | 'connected', onconnectionstatechange() {}};
    let closed = 0;
    const lost = watchPeerLoss(peer, {close() { closed++; }}, true)!;
    peer.onconnectionstatechange();
    t.mock.timers.tick(11999);
    assert.equal(lost.aborted, false);
    if (outcome === 'iceRecovered') peer.iceConnectionState = 'connected';
    else { peer.connectionState = outcome; if (outcome === 'connected') peer.iceConnectionState = 'connected'; }
    peer.onconnectionstatechange();
    assert.equal(lost.aborted, outcome === 'failed');
    t.mock.timers.tick(1);
    assert.equal(closed, outcome === 'failed' || outcome === 'disconnected' ? 1 : 0);
  }
});

test('a second ICE outage is timed even if the aggregate connection state stays disconnected', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const peer = {connectionState: 'disconnected' as const, iceConnectionState: 'disconnected' as 'connected' | 'disconnected',
    onconnectionstatechange() {}, oniceconnectionstatechange() {}};
  const lost = watchPeerLoss(peer, {close() {}}, true)!;
  peer.oniceconnectionstatechange();
  t.mock.timers.tick(6000);
  peer.iceConnectionState = 'connected';
  peer.oniceconnectionstatechange();
  t.mock.timers.tick(15000);
  assert.equal(lost.aborted, false);
  peer.iceConnectionState = 'disconnected';
  peer.oniceconnectionstatechange();
  t.mock.timers.tick(12000);
  assert.equal(lost.aborted, true);
});

test('persistent observation survives the channel closing before the close event', async () => {
  const {abandonedChannel} = await import('../backend/readonly-runner/channel-lifecycle.ts');
  const {serveConnections} = await import('../backend/readonly-runner/runner-credential.ts');
  const stopped = new AbortController();
  const loss = new Error('data_channel_unavailable');
  assert.equal(abandonedChannel(loss, 'closing', true, false), false);
  assert.equal(abandonedChannel(loss, 'closed', true, false), false);
  assert.equal(abandonedChannel(loss, 'closed', true, true), true);
  assert.equal(abandonedChannel(loss, 'open', true, true), false);
  assert.equal(abandonedChannel(loss, 'closing', false, true), false);
  assert.equal(abandonedChannel(new Error('pty_stream_ended'), 'closed', true, true), false);
  assert.equal(abandonedChannel(new Error('pairing_denied'), 'closed', true, true), false);
  let attempts = 0, resets = 0;
  await serveConnections(true, stopped.signal, async () => {
    if (++attempts === 2) { stopped.abort(); return; }
    const wire = {readyState: 'closing'} as RTCDataChannel;
    try { await sendBounded(wire, Buffer.from('data'), {throwIfFailed() {}} as PtyFrameReader); }
    catch (error) { if (!abandonedChannel(error, wire.readyState, true, true)) throw error; }
  }, () => { resets++; });
  assert.equal(attempts, 2);
  assert.equal(resets, 1);
});

test('replay checks authority after a drain before releasing any more bytes', async () => {
  const events: string[] = [];
  let buffered = 0, revoked = false;
  const wire = {
    readyState: 'open',
    get bufferedAmount() { return buffered; },
    send() {
      events.push('sent');
      buffered = 300000;
      setTimeout(() => { revoked = true; buffered = 0; }, 1);
    },
  } as unknown as RTCDataChannel;
  const reader = {throwIfFailed() {}} as PtyFrameReader;
  await assert.rejects(sendBounded(wire, Buffer.alloc(32768), reader, async () => {
    events.push('checked');
    if (revoked) throw new Error('withdrawn');
  }), /withdrawn/);
  assert.deepEqual(events, ['checked', 'sent', 'checked']);
});
