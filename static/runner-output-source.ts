// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {ReadOnlyRemoteSource} from './readonly-remote-transport.ts';
import type {TerminalEvents, TerminalOpen, TransportRequestInit} from './transport-contract.ts';

export type ExactRunnerSession = Readonly<{name: string; created: number}>;
export type ScopedRunnerRequest = (input: string, init?: TransportRequestInit) => Promise<Response>;

const MAX_QUEUED_BYTES = 8 * 1024 * 1024 + 64 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;
const HISTORY_END = '{"t":"history_end"}';

/** One already authenticated, ordered output channel and one exact session incarnation. */
export function createRunnerOutputSource(channel: RTCDataChannel, session: ExactRunnerSession,
  requestScoped: ScopedRunnerRequest): ReadOnlyRemoteSource {
  if (!session.name || !Number.isFinite(session.created) || session.created <= 0 || !channel.ordered ||
      channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
      channel.label !== 'terminal-output') throw new TypeError('runner_channel_invalid');
  channel.binaryType = 'arraybuffer';
  let closed = false, disposed = false, attached = false, opened = false;
  let events: TerminalEvents | null = null;
  let unavailable: ((reason: string) => void) | null = null;
  let queuedBytes = 0;
  const queued: (string | ArrayBuffer)[] = [];
  const finish = (reason: 'closed' | 'unavailable' | 'disposed') => {
    if (closed) return;
    closed = true; queued.length = 0; queuedBytes = 0;
    if (channel.readyState !== 'closed') channel.close();
    if (!disposed) events?.closed({opened, code: reason === 'closed' ? 1000 : 1006, reason});
    if (!disposed && reason !== 'disposed') unavailable?.('runner_channel_closed');
  };
  const incoming = (event: MessageEvent) => {
    if (closed) return;
    const data: unknown = event.data;
    if (!(data instanceof ArrayBuffer) && data !== HISTORY_END) { finish('unavailable'); return; }
    const size = typeof data === 'string' ? data.length : data.byteLength;
    if (size > MAX_FRAME_BYTES || (!attached && queuedBytes + size > MAX_QUEUED_BYTES)) {
      finish('unavailable'); return;
    }
    if (events && opened) events.frame(data);
    else { queued.push(data); queuedBytes += size; }
  };
  channel.addEventListener('message', incoming);
  channel.addEventListener('close', () => finish('unavailable'));
  channel.addEventListener('error', () => finish('unavailable'));
  return {
    async open() { if (closed || channel.readyState !== 'open') throw new Error('runner_channel_unavailable'); },
    async request(input: string, init?: TransportRequestInit) {
      if (closed) throw new Error('runner_channel_unavailable');
      return requestScoped(input, init);
    },
    openTerminal(spec: TerminalOpen, terminalEvents: TerminalEvents) {
      if (closed || attached || spec.name !== session.name || spec.created !== session.created ||
          spec.mode !== 'output-only' || spec.inputAck !== null) throw new TypeError('runner_session_scope_invalid');
      attached = true; events = terminalEvents;
      queueMicrotask(() => {
        if (closed || disposed) return;
        opened = true; terminalEvents.opened();
        for (const data of queued) terminalEvents.frame(data);
        queued.length = 0; queuedBytes = 0;
      });
      return {get state() { return closed ? 'closed' as const : 'open' as const; }, close() { finish('closed'); }};
    },
    onUnavailable(listener: (reason: string) => void) {
      unavailable = listener;
      if (closed) queueMicrotask(() => { if (!disposed) listener('runner_channel_closed'); });
      return () => { if (unavailable === listener) unavailable = null; };
    },
    dispose() {
      if (disposed) return;
      disposed = true; events = null; unavailable = null; finish('disposed');
      channel.removeEventListener('message', incoming);
    },
  };
}
