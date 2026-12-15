// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {connect, type Socket} from 'node:net';
import {PtyFrameReader, type PtyFrame} from './frame-reader.ts';
import type {SessionIdentity} from './managed-inventory.ts';
import {MAX_INTERACTIVE_INPUT_BYTES, MAX_INTERACTIVE_SEQUENCE} from './managed-v1-interactive-protocol.ts';

const HOST_REPLY_TIMEOUT_MS = 5_000;
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_NATIVE_DATA_BYTES = 8 * 1024 * 1024;

function frame(kind: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'ascii');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function object(payload: Buffer): Record<string, unknown> {
  if (payload.length > MAX_REPLY_BYTES) throw new Error('interactive_host_reply_invalid');
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(payload)); }
  catch { throw new Error('interactive_host_reply_invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('interactive_host_reply_invalid');
  return value as Record<string, unknown>;
}

async function write(socket: Socket, data: Buffer): Promise<void> {
  if (socket.destroyed) throw new Error('interactive_host_closed');
  if (socket.write(data)) return;
  await new Promise<void>((resolve, reject) => {
    const done = (error?: Error) => {
      socket.off('drain', onDrain); socket.off('error', onError); socket.off('close', onClose);
      if (error) reject(error); else resolve();
    };
    const onDrain = () => done();
    const onError = () => done(new Error('interactive_host_closed'));
    const onClose = () => done(new Error('interactive_host_closed'));
    socket.once('drain', onDrain); socket.once('error', onError); socket.once('close', onClose);
  });
}

export type NativeResizeResult = Readonly<{accepted: boolean; rows: number; cols: number;
  owner: 'you' | 'other' | 'none'}>;
type Size = Omit<NativeResizeResult, 'accepted'>;
type NativeReply = Readonly<{reply: Record<string, unknown>; size: Size | null; revision: number}>;
type Pending = {kind: string; resolve: (reply: NativeReply) => void; reject: (error: Error) => void};

/** One native acknowledged-input actor for one selected incarnation and one DTLS channel. */
export class ManagedV1PtyWriter {
  private readonly socket: Socket;
  private readonly reader: PtyFrameReader;
  private readonly actor: Readonly<{slot: number; generation: number}>;
  private readonly created: number;
  private pending: Pending | null = null;
  private nextResizeSequence = 1;
  private nextInputSequence = 1;
  private lastSize: Size | null = null;
  private sizeRevision = 0;
  private sizeListener: ((size: Size) => void) | null = null;
  private busy = false;
  private closed = false;

  isOpen(): boolean { return !this.closed && !this.socket.destroyed; }
  setSizeListener(listener: ((size: Size) => void) | null): void {
    if (this.closed) throw new Error('interactive_host_closed');
    this.sizeListener = listener;
  }

  private constructor(socket: Socket, reader: PtyFrameReader,
    actor: {slot: number; generation: number}, created: number) {
    this.socket = socket;
    this.reader = reader;
    this.actor = actor;
    this.created = created;
    void this.pump();
  }

  static async open(socketPath: string, selected: SessionIdentity,
    signal?: AbortSignal): Promise<ManagedV1PtyWriter> {
    if (signal?.aborted) throw new Error('interactive_host_closed');
    const socket = connect(socketPath);
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.off('connect', onConnect);
          socket.off('error', onError);
          signal?.removeEventListener('abort', onAbort);
          if (error) {
            // A late connect/error after timeout must never revive the actor.
            socket.once('error', () => {});
            socket.destroy();
            reject(error);
          } else resolve();
        };
        const onConnect = () => finish();
        const onError = () => finish(new Error('interactive_host_closed'));
        const onAbort = () => finish(new Error('interactive_host_closed'));
        const timer = setTimeout(() => finish(new Error('interactive_host_timeout')),
          HOST_REPLY_TIMEOUT_MS);
        socket.once('connect', onConnect);
        socket.once('error', onError);
        signal?.addEventListener('abort', onAbort, {once: true});
        if (signal?.aborted) onAbort();
      });
      const reader = new PtyFrameReader(socket, {controlFrameBytes: MAX_REPLY_BYTES,
        dataFrameBytes: MAX_NATIVE_DATA_BYTES, bufferedBytes: MAX_NATIVE_DATA_BYTES + MAX_REPLY_BYTES,
        pauseAtBytes: MAX_NATIVE_DATA_BYTES});
      const request = {op: 'attach_if', name: selected.name, created: selected.created,
        size: 'claim', input_ack_v2: {mode: 'new', created: selected.created}};
      await write(socket, frame('C', Buffer.from(JSON.stringify(request))));
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => reader.abort(new Error('interactive_host_closed'));
      signal?.addEventListener('abort', onAbort, {once: true});
      if (signal?.aborted) onAbort();
      const greeting = await Promise.race([reader.next(), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('interactive_host_timeout')), HOST_REPLY_TIMEOUT_MS);
      })]).finally(() => {
        if (timeout) clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
      });
      if (greeting.kind !== 'C') throw new Error('interactive_host_reply_invalid');
      const reply = object(greeting.payload);
      const capabilities = reply.pty_capabilities;
      const ack = reply.input_ack_v2;
      if (reply.ok !== true ||
          !Array.isArray(capabilities) || !capabilities.includes('acknowledged_input_v2') ||
          !ack || typeof ack !== 'object' || Array.isArray(ack) ||
          (ack as Record<string, unknown>).created !== selected.created ||
          !Number.isInteger((ack as Record<string, unknown>).slot) ||
          !Number.isInteger((ack as Record<string, unknown>).generation))
        throw new Error('interactive_host_refused');
      return new ManagedV1PtyWriter(socket, reader,
        {slot: (ack as Record<string, number>).slot, generation: (ack as Record<string, number>).generation},
        selected.created);
    } catch (error) { socket.destroy(); throw error; }
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const next = await this.reader.next();
        if (next.kind === 'D') continue; // Writer attachment never forwards output.
        if (next.kind === 'X') throw new Error('interactive_host_closed');
        if (next.kind === 'S') {
          const value = object(next.payload);
          if (Object.keys(value).length !== 3 || !Object.hasOwn(value, 'rows') ||
              !Object.hasOwn(value, 'cols') || !Object.hasOwn(value, 'owner') ||
              !Number.isSafeInteger(value.rows) || (value.rows as number) < 2 || (value.rows as number) > 65535 ||
              !Number.isSafeInteger(value.cols) || (value.cols as number) < 2 || (value.cols as number) > 65535 ||
              (value.owner !== 'you' && value.owner !== 'other' && value.owner !== 'none'))
            throw new Error('interactive_host_reply_invalid');
          this.lastSize = {rows: value.rows as number, cols: value.cols as number,
            owner: value.owner};
          this.sizeRevision++;
          // A report after the correlated C is an independent native change.
          // Never substitute it for the geometry captured at that C.
          if (this.pending?.kind !== 'R') this.sizeListener?.(this.lastSize);
          continue;
        }
        if (next.kind !== 'C' || !this.pending) throw new Error('interactive_host_reply_invalid');
        const reply = object(next.payload);
        const pending = this.pending;
        this.pending = null;
        pending.resolve({reply, size: this.lastSize, revision: this.sizeRevision});
      }
    } catch (error) {
      if (this.pending) { this.pending.reject(error as Error); this.pending = null; }
      this.close();
    }
  }

  private async command(kind: string, payload: Buffer): Promise<NativeReply> {
    if (this.closed || this.pending) throw new Error('interactive_host_unavailable');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = new Promise<NativeReply>((resolve, reject) => {
      this.pending = {kind, resolve, reject};
      timer = setTimeout(() => {
        this.close();
        reject(new Error('interactive_host_timeout'));
      }, HOST_REPLY_TIMEOUT_MS);
    });
    void reply.catch(() => {}); // A concurrent socket write can fail before the await below.
    try {
      await write(this.socket, frame(kind, payload));
      return await reply;
    } catch (error) { this.close(); throw error; }
    finally { if (timer) clearTimeout(timer); }
  }

  async input(seq: number, bytes: Buffer): Promise<boolean> {
    if (this.busy || !Number.isInteger(seq) || seq !== this.nextInputSequence || seq > MAX_INTERACTIVE_SEQUENCE ||
        bytes.length < 1 || bytes.length > MAX_INTERACTIVE_INPUT_BYTES)
      throw new Error('interactive_input_invalid');
    this.busy = true;
    const payload = Buffer.allocUnsafe(4 + bytes.length);
    payload.writeInt32BE(seq, 0);
    bytes.copy(payload, 4);
    try {
      const {reply} = await this.command('I', payload);
      if (reply.seq !== seq || reply.created !== this.created || reply.slot !== this.actor.slot ||
          reply.generation !== this.actor.generation || typeof reply.input_ack !== 'boolean')
        { this.close(); throw new Error('interactive_host_reply_invalid'); }
      if (reply.input_ack) this.nextInputSequence++;
      return reply.input_ack;
    } finally {
      // Accepted input must not hold back agent wake-ups or account switches.
      if (!this.closed) {
        const clean = {slot: this.actor.slot, generation: this.actor.generation, dirty: false};
        try { await write(this.socket, frame('H', Buffer.from(JSON.stringify(clean)))); }
        catch { this.close(); }
      }
      this.busy = false;
    }
  }

  async resize(rows: number, cols: number): Promise<NativeResizeResult> {
    if (this.busy || this.nextResizeSequence > MAX_INTERACTIVE_SEQUENCE ||
        !Number.isInteger(rows) || rows < 2 || rows > 1000 ||
        !Number.isInteger(cols) || cols < 2 || cols > 1000)
      throw new Error('interactive_resize_invalid');
    this.busy = true;
    try {
      const seq = this.nextResizeSequence;
      const before = this.sizeRevision;
      const {reply, size, revision} = await this.command('R', Buffer.from(JSON.stringify({rows, cols,
        size: 'claim', resize_ack_v1: seq})));
      if (reply.resize_ack_v1 !== true || reply.seq !== seq ||
          reply.created !== this.created || reply.slot !== this.actor.slot ||
          reply.generation !== this.actor.generation || typeof reply.accepted !== 'boolean')
        { this.close(); throw new Error('interactive_host_reply_invalid'); }
      if (!size || (reply.accepted && (revision <= before || size.rows !== rows ||
          size.cols !== cols || size.owner !== 'you'))) {
        this.close(); throw new Error('interactive_host_reply_invalid');
      }
      this.nextResizeSequence++;
      return {accepted: reply.accepted, rows: size.rows, cols: size.cols, owner: size.owner};
    } finally { this.busy = false; }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sizeListener = null;
    this.pending?.reject(new Error('interactive_host_closed'));
    this.pending = null;
    this.reader.abort(new Error('interactive_host_closed'));
    this.socket.destroy();
  }
}
