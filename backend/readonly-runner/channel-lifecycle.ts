// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import type {RTCDataChannel, RTCPeerConnection} from 'werift';
import type {PtyFrameReader} from './frame-reader.ts';

/** A peer close is a completed managed observation only after history was sent. */
export function completedManagedObservation(error: unknown, channelClosed: boolean, historySent: boolean): boolean {
  return channelClosed && historySent && error instanceof Error &&
    (error.message === 'data_channel_closed' || error.message === 'data_channel_unavailable');
}

export async function closeDataChannelGracefully(channel: RTCDataChannel, timeoutMs = 2_000, lostPeer?: AbortSignal): Promise<void> {
  if (lostPeer?.aborted || channel.readyState === 'closed') return;
  const drainDeadline = Date.now() + timeoutMs;
  while (channel.bufferedAmount > 0) {
    if (lostPeer?.aborted) return;
    if (channel.readyState !== 'open') throw new Error('data_channel_unavailable');
    if (Date.now() >= drainDeadline) throw new Error('data_channel_drain_timeout');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
  }
  if (lostPeer?.aborted) return;
  await new Promise<void>((resolveClose, rejectClose) => {
    const previous = channel.onclose;
    const cleanup = () => {
      clearTimeout(timeout);
      lostPeer?.removeEventListener('abort', onLoss);
      if (channel.onclose === onClose) channel.onclose = previous;
    };
    const onLoss = () => { cleanup(); resolveClose(); };
    const onClose = () => {
      cleanup();
      previous?.();
      resolveClose();
    };
    const timeout = setTimeout(() => {
      cleanup();
      rejectClose(new Error('data_channel_close_timeout'));
    }, timeoutMs);
    channel.onclose = onClose;
    lostPeer?.addEventListener('abort', onLoss, {once: true});
    try { channel.close(); }
    catch (error) {
      cleanup();
      rejectClose(error);
    }
  });
}

const peerLost = Symbol('peerLost');

// A local quit may stop at any point. Peer loss is only a completed observation
// once the browser was sent the complete history.
export function completedObservationAbort(signal: AbortSignal | undefined, error: unknown, historySent: boolean): boolean {
  return signal?.aborted === true && error instanceof Error && error.message === 'managed_console_closed' &&
    (signal.reason !== peerLost || historySent);
}

export function watchPeerLoss(peer: Pick<RTCPeerConnection, 'connectionState' | 'onconnectionstatechange'>,
  channel: Pick<RTCDataChannel, 'close'>, persistent: boolean): AbortSignal | undefined {
  const lostPeer = persistent ? new AbortController() : null;
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected') {
      // A vanished peer cannot acknowledge SCTP shutdown. Release the local observation
      // even if the data channel remains in "closing" indefinitely.
      lostPeer?.abort(peerLost);
      channel.close();
    }
  };
  return lostPeer?.signal;
}

const DATA_CHANNEL_CHUNK_BYTES = 16 * 1024;
const DATA_CHANNEL_HIGH_WATER_BYTES = 256 * 1024;
const DATA_CHANNEL_DRAIN_TIMEOUT_MS = 30_000;

export async function sendBounded(channel: RTCDataChannel, data: Buffer, reader: PtyFrameReader): Promise<void> {
  for (let offset = 0; offset < data.length; offset += DATA_CHANNEL_CHUNK_BYTES) {
    reader.throwIfFailed();
    const chunk = data.subarray(offset, Math.min(offset + DATA_CHANNEL_CHUNK_BYTES, data.length));
    if (channel.readyState !== 'open') throw new Error('data_channel_unavailable');
    channel.send(chunk);
    const deadline = Date.now() + DATA_CHANNEL_DRAIN_TIMEOUT_MS;
    while (channel.bufferedAmount > DATA_CHANNEL_HIGH_WATER_BYTES) {
      reader.throwIfFailed();
      if (channel.readyState !== 'open') throw new Error('data_channel_unavailable');
      if (Date.now() >= deadline) throw new Error('data_channel_backpressure_timeout');
      await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
    }
  }
}
