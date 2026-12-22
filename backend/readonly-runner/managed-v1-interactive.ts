// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {MAX_INTERACTIVE_CONTROL_BYTES, parseInteractiveMessage} from './managed-v1-interactive-protocol.ts';
import type {SessionIdentity} from './managed-inventory.ts';
import {createUploadReceiver, type UploadStore} from './managed-v1-upload.ts';
import {createDocumentSender, type Documents} from './managed-v1-documents.ts';
import {ManagedV1PtyWriter} from './managed-v1-pty-writer.ts';

const MAX_REPORT_BUFFER_BYTES = 256 * 1024;

type Channel = {
  readonly readyState: string;
  readonly bufferedAmount: number;
  onmessage?: ((event: {data: string | Buffer}) => void) | null | undefined;
  addEventListener(type: 'close', listener: () => void): void;
  removeEventListener(type: 'close', listener: () => void): void;
  send(data: string): void;
  close(): void;
};

type Writer = Pick<ManagedV1PtyWriter, 'input' | 'resize' | 'close' | 'isOpen'> &
  Partial<Pick<ManagedV1PtyWriter, 'setSizeListener'>>;
export type InteractiveOptions = Readonly<{
  channel: Channel;
  selected: SessionIdentity;
  browserFingerprint: Uint8Array;
  socketPath: string;
  signal: AbortSignal;
  confirm: (request: Readonly<{name: string; created: number; browserFingerprint: Uint8Array}>,
    signal: AbortSignal) => Promise<boolean>;
  checkOwner?: () => Promise<void>;
  onGranted?: () => void;
  allowInteractive?: boolean;
  documents?: Documents;
  uploads?: UploadStore;
  scoped?: Readonly<{handle(data: unknown): Promise<void>; close(): void;
    setInteractiveGranted?(value: boolean, ready?: () => boolean): void}>;
  openWriter?: (path: string, selected: SessionIdentity, signal: AbortSignal) => Promise<Writer>;
}>;

/** Dormant opt-in control on the already authenticated and selected DTLS channel. */
export function startManagedV1Interactive(options: InteractiveOptions): {close(): void; historyReady(): void} {
  const {channel, selected, signal} = options;
  const fingerprint = Uint8Array.from(options.browserFingerprint);
  if (fingerprint.length !== 32 || channel.readyState !== 'open' || signal.aborted)
    throw new Error('interactive_scope_invalid');
  const lifetime = new AbortController();
  // A file-backed choice is provisional until the exact observer has sent
  // its authorized history. Keep one early request pending, never its input.
  let historyReady: () => void = () => {};
  const history = options.checkOwner && new Promise<void>(resolve => { historyReady = resolve; });
  let state: 'offered' | 'pending' | 'granted' | 'refused' | 'closed' = 'offered';
  let writer: Writer | null = null;
  const store = options.uploads;
  const uploads = store && createUploadReceiver(channel, selected, {
    begin: (...args) => store.begin(...args),
    current: async signal => state === 'granted' && writer?.isOpen() === true &&
      await store.current(signal) && state === 'granted' && writer?.isOpen() === true,
  });
  const documents = options.documents;
  const sender = documents && createDocumentSender(channel, selected, {
    ...documents,
    current: async signal => state === 'granted' && writer?.isOpen() === true &&
      await documents.current(signal) && state === 'granted' && writer?.isOpen() === true,
  }, lifetime.signal);
  let interactiveInFlight = false;
  let scopedInFlight = false;
  let nextResizeSequence = 1;
  let resizeInFlight = false;
  let deferredSize: {rows: number; cols: number; owner: 'you' | 'other' | 'none'} | null = null;
  const isClosed = () => state === 'closed' || lifetime.signal.aborted || channel.readyState !== 'open';
  const close = () => {
    if (state === 'closed') return;
    state = 'closed';
    lifetime.abort();
    historyReady();
    uploads?.close();
    sender?.close();
    options.scoped?.setInteractiveGranted?.(false);
    try { writer?.close(); }
    catch { /* A faulty native writer cannot retain the channel listeners. */ }
    finally {
      writer = null;
      try { options.scoped?.close(); }
      catch { /* Cleanup continues if a local projector is faulty. */ }
      channel.removeEventListener('close', close);
      signal.removeEventListener('abort', onAbort);
      if (channel.onmessage === onMessage) channel.onmessage = null;
    }
  };
  const onAbort = () => { close(); channel.close(); };
  const send = (value: object) => {
    if (channel.readyState !== 'open' || lifetime.signal.aborted) throw new Error('interactive_channel_closed');
    channel.send(JSON.stringify(value));
  };
  const handle = async (data: unknown) => {
    if (options.allowInteractive === false) throw new Error('interactive_disabled');
    const control = parseInteractiveMessage(data);
    if (state === 'offered') {
      if (control.t !== 'interactive_request' || control.name !== selected.name ||
          control.created !== selected.created) throw new Error('interactive_scope_invalid');
      state = 'pending';
      if (history) {
        await history;
        if (isClosed()) return;
      }
      const approved = await options.confirm({name: selected.name, created: selected.created,
        browserFingerprint: Uint8Array.from(fingerprint)}, lifetime.signal);
      if (isClosed()) return;
      if (!approved) {
        state = 'refused';
        send({v: 3, t: 'interactive_refused', reason: 'denied'});
        return;
      }
      try {
        writer = await (options.openWriter ?? ManagedV1PtyWriter.open)(options.socketPath,
          selected, lifetime.signal);
      } catch {
        if (isClosed()) return;
        state = 'refused';
        send({v: 3, t: 'interactive_refused', reason: 'unavailable'});
        return;
      }
      if (isClosed()) { writer.close(); writer = null; return; }
      if (options.checkOwner) {
        await options.checkOwner();
        if (isClosed()) return;
        if (!writer.isOpen()) throw new Error('interactive_writer_closed');
      }
      state = 'granted';
      options.scoped?.setInteractiveGranted?.(true, () => writer?.isOpen() === true);
      send({v: 3, t: 'interactive_granted', name: selected.name, created: selected.created});
      options.onGranted?.();
      writer.setSizeListener?.(size => {
        if (isClosed()) return;
        if (resizeInFlight) {deferredSize = size; return;}
        if (!Number.isSafeInteger(channel.bufferedAmount) ||
            channel.bufferedAmount > MAX_REPORT_BUFFER_BYTES) { channel.close(); close(); return; }
        try { send({v: 3, t: 'size_report', name: selected.name, created: selected.created,
          rows: size.rows, cols: size.cols, owner: size.owner}); }
        catch { channel.close(); close(); }
      });
      return;
    }
    if (state !== 'granted' || !writer) throw new Error('interactive_sequence_invalid');
    if (control.t === 'input') {
      const accepted = await writer.input(control.seq, control.bytes);
      if (!isClosed()) send({v: 3, t: 'input_ack', seq: control.seq, accepted});
      return;
    }
    if (control.t === 'resize') {
      if (control.seq !== nextResizeSequence) throw new Error('interactive_sequence_invalid');
      resizeInFlight = true;
      let actual: Awaited<ReturnType<Writer['resize']>>;
      try { actual = await writer.resize(control.rows, control.cols); }
      catch (error) { resizeInFlight = false; deferredSize = null; throw error; }
      // The command is capped at 1000, but native S metadata may be larger.
      const dimension = (value: number) => Number.isSafeInteger(value) && value >= 2 && value <= 65535;
      if (!actual || typeof actual.accepted !== 'boolean' || !dimension(actual.rows) ||
          !dimension(actual.cols) || !['you', 'other', 'none'].includes(actual.owner) ||
          (actual.accepted && (actual.rows !== control.rows || actual.cols !== control.cols ||
            actual.owner !== 'you'))) throw new Error('interactive_host_reply_invalid');
      if (!isClosed()) {
        nextResizeSequence++;
        send({v: 3, t: 'resize_ack', seq: control.seq, rows: control.rows, cols: control.cols,
          accepted: actual.accepted, ...(actual.accepted ? {} :
            {actual_rows: actual.rows, actual_cols: actual.cols, owner: actual.owner})});
        resizeInFlight = false;
        if (deferredSize) {
          const size = deferredSize; deferredSize = null;
          if (!Number.isSafeInteger(channel.bufferedAmount) ||
              channel.bufferedAmount > MAX_REPORT_BUFFER_BYTES) { channel.close(); close(); return; }
          send({v: 3, t: 'size_report', name: selected.name, created: selected.created,
            rows: size.rows, cols: size.cols, owner: size.owner});
        }
      }
      return;
    }
    throw new Error('interactive_sequence_invalid');
  };
  const onMessage = (event: {data: string | Buffer}) => {
    if (state === 'closed') return;
    let task: Promise<void>;
    let scoped = false;
    try {
      // Route only a bounded text frame; JSON.parse must not see an untrusted
      // oversized payload before either control parser gets to enforce its cap.
      if (typeof event.data !== 'string' || event.data.length > MAX_INTERACTIVE_CONTROL_BYTES ||
          Buffer.byteLength(event.data, 'utf8') > MAX_INTERACTIVE_CONTROL_BYTES)
        throw new Error('interactive_frame_invalid');
      const parsed = JSON.parse(event.data) as unknown;
      if (uploads && parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
          uploads.receive(parsed as Record<string, unknown>)) return;
      if (sender && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const row = parsed as Record<string, unknown>;
        if (row.t === 'document_read' || row.t === 'document_cancel' || row.t === 'document_describe') {
          void sender.handle(row);
          return;
        }
      }
      scoped = !!(parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).t === 'inventory_snapshot_v1_request');
      if (scoped ? scopedInFlight : interactiveInFlight) {
        channel.close(); close(); return;
      }
      if (scoped) scopedInFlight = true; else interactiveInFlight = true;
      task = scoped && options.scoped ? options.scoped.handle(event.data) : handle(event.data);
    } catch { task = Promise.reject(new Error('interactive_frame_invalid')); }
    void task.catch(() => { channel.close(); close(); })
      .finally(() => { if (scoped) scopedInFlight = false; else interactiveInFlight = false; });
  };
  channel.addEventListener('close', close);
  signal.addEventListener('abort', onAbort, {once: true});
  channel.onmessage = onMessage;
  if (channel.readyState !== 'open' || signal.aborted) onAbort();
  return {close, historyReady};
}
