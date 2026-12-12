// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {TransportUnavailableError} from './transport-contract.ts';
import type {MeshTransport, TerminalChannel, TerminalEvents, TerminalOpen, TransportRequestInit} from './transport-contract.ts';

/** An already associated source. It owns peer verification, session scope, framing and outage handling. */
export interface ReadOnlyRemoteSource {
  open(): Promise<void>;
  request(input: string, init?: TransportRequestInit): Promise<Response>;
  openTerminal(spec: TerminalOpen, events: TerminalEvents): Pick<TerminalChannel, 'state' | 'close'>;
  onUnavailable(listener: (reason: string) => void): () => void;
  dispose(): void;
}

/**
 * Adapts a verified, injected remote source to the Mesh UI's output-only contract.
 * No network format or identity decision is made here; the source must fail closed on lost authority.
 * The page's local adapter remains a separate, unchanged entry point.
 */
export function createReadOnlyRemoteTransport(source: ReadOnlyRemoteSource): MeshTransport {
  let disposed = false;
  const available = () => {
    if (disposed) throw new TransportUnavailableError('remote_disposed');
  };
  return {
    version: 1,
    capabilities: Object.freeze({documents: 'unsupported', push: false, terminalMode: 'output-only',
      terminalHistory: 'blocks'}),
    async open() { available(); await source.open(); },
    async request(input: string, init: TransportRequestInit = {}) {
      available();
      if ((init.method ?? 'GET').toUpperCase() !== 'GET' || init.body != null) {
        throw new TypeError('remote_write_refused');
      }
      return source.request(input, init);
    },
    openTerminal(spec, events) {
      available();
      if (spec.mode !== 'output-only' || spec.inputAck !== null || !Number.isFinite(spec.created)) {
        throw new TypeError('remote_terminal_scope_invalid');
      }
      const channel = source.openTerminal(spec, events);
      return {
        get state() { return channel.state; },
        send() { throw new TypeError('remote_terminal_input_refused'); },
        close() { channel.close(); },
      };
    },
    onUnavailable(listener) { available(); return source.onUnavailable(listener); },
    dispose() { if (!disposed) { disposed = true; source.dispose(); } },
  };
}
