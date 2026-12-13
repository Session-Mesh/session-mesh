// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import type {RTCDataChannel} from 'werift';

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
