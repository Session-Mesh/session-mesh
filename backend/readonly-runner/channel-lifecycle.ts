// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import type {RTCDataChannel, RTCPeerConnection} from 'werift';

/** A peer close is a completed managed observation only after history was sent. */
export function completedManagedObservation(error: unknown, channelClosed: boolean, historySent: boolean): boolean {
  return channelClosed && historySent && error instanceof Error &&
    (error.message === 'data_channel_closed' || error.message === 'data_channel_unavailable');
}

export async function closeDataChannelGracefully(channel: RTCDataChannel, timeoutMs = 2_000): Promise<void> {
  if (channel.readyState === 'closed') return;
  const drainDeadline = Date.now() + timeoutMs;
  while (channel.bufferedAmount > 0) {
    if (channel.readyState !== 'open') throw new Error('data_channel_unavailable');
    if (Date.now() >= drainDeadline) throw new Error('data_channel_drain_timeout');
    await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
  }
  await new Promise<void>((resolveClose, rejectClose) => {
    const previous = channel.onclose;
    const timeout = setTimeout(() => {
      if (channel.onclose === onClose) channel.onclose = previous;
      rejectClose(new Error('data_channel_close_timeout'));
    }, timeoutMs);
    const onClose = () => {
      clearTimeout(timeout);
      previous?.();
      channel.onclose = previous;
      resolveClose();
    };
    channel.onclose = onClose;
    try { channel.close(); }
    catch (error) {
      clearTimeout(timeout);
      channel.onclose = previous;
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
