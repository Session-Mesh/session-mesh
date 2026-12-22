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

/** A disappearing data channel may enter closing before its close event.
 * Only an established persistent observation may return to accepting a NEW
 * selection. A local PTY error, denial or invalid proof must still propagate. */
export function abandonedChannel(error: unknown, state: RTCDataChannel['readyState'], persistent: boolean, historySent: boolean): boolean {
  return persistent && historySent && (state === 'closing' || state === 'closed') && error instanceof Error &&
    ['data_channel_unavailable', 'data_channel_closed', 'data_channel_close_timeout'].includes(error.message);
}

const peerLost = Symbol('peerLost');

// A local quit may stop at any point. Peer loss is only a completed observation
// once the browser was sent the complete history.
export function completedObservationAbort(signal: AbortSignal | undefined, error: unknown, historySent: boolean): boolean {
  return signal?.aborted === true && error instanceof Error && error.message === 'managed_console_closed' &&
    (signal.reason !== peerLost || historySent);
}

export function watchPeerLoss(peer: Pick<RTCPeerConnection, 'connectionState' | 'onconnectionstatechange'> & Partial<Pick<RTCPeerConnection, 'iceConnectionState' | 'oniceconnectionstatechange'>>,
  channel: Pick<RTCDataChannel, 'close'>, persistent: boolean): AbortSignal | undefined {
  const lostPeer = persistent ? new AbortController() : null;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const lose = () => {
    if (ended) return;
    ended = true;
    lostPeer?.abort(peerLost);
    channel.close();
  };
  const update = () => {
    if (ended) return;
    const ice = peer.iceConnectionState;
    const failed = peer.connectionState === 'failed' || ice === 'failed';
    if (!failed && persistent && peer.connectionState !== 'closed' &&
        (ice === 'disconnected' || (peer.connectionState === 'disconnected' &&
          ice !== 'connected' && ice !== 'completed' && ice !== 'closed'))) {
      // A transient ICE interruption is recoverable. Check ICE itself because
      // some implementations leave the aggregate peer state disconnected.
      grace ??= setTimeout(() => {
        grace = undefined;
        if (peer.connectionState !== 'closed' && peer.iceConnectionState !== 'connected' &&
            peer.iceConnectionState !== 'completed') lose();
      }, 12_000);
      return;
    }
    clearTimeout(grace);
    grace = undefined;
    if (failed || (!persistent && peer.connectionState === 'disconnected')) lose();
  };
  peer.onconnectionstatechange = update;
  if (persistent) peer.oniceconnectionstatechange = update;
  return lostPeer?.signal;
}

const DATA_CHANNEL_CHUNK_BYTES = 16 * 1024;
const DATA_CHANNEL_HIGH_WATER_BYTES = 256 * 1024;
const DATA_CHANNEL_DRAIN_TIMEOUT_MS = 30_000;

export async function sendBounded(channel: RTCDataChannel, data: Buffer, reader: PtyFrameReader,
  beforeBurst?: () => Promise<void>): Promise<void> {
  let check = beforeBurst;
  for (let offset = 0; offset < data.length; offset += DATA_CHANNEL_CHUNK_BYTES) {
    reader.throwIfFailed();
    // Adjacent chunks are sent synchronously. A drain yields to local
    // grant changes, so validate again before resuming the snapshot.
    if (check) {
      await check();
      reader.throwIfFailed();
      check = undefined;
    }
    const chunk = data.subarray(offset, Math.min(offset + DATA_CHANNEL_CHUNK_BYTES, data.length));
    if (channel.readyState !== 'open') throw new Error('data_channel_unavailable');
    channel.send(chunk);
    const deadline = Date.now() + DATA_CHANNEL_DRAIN_TIMEOUT_MS;
    while (channel.bufferedAmount > DATA_CHANNEL_HIGH_WATER_BYTES) {
      reader.throwIfFailed();
      if (channel.readyState !== 'open') throw new Error('data_channel_unavailable');
      if (Date.now() >= deadline) throw new Error('data_channel_backpressure_timeout');
      await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
      check = beforeBurst;
    }
  }
}
