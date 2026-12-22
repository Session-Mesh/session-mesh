// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import type {Socket} from 'node:net';

export type PtyFrame = {kind: string; payload: Buffer};

export class PtyFrameReader {
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;
  private buffered = 0;
  private bufferOwned = false;
  private wake: (() => void) | undefined;
  private failure: Error | undefined;
  private ended = false;
  private readonly socket: Socket;
  private readonly limits: {
    controlFrameBytes: number;
    dataFrameBytes: number;
    bufferedBytes: number;
    pauseAtBytes: number;
  };

  constructor(socket: Socket, limits: {
    controlFrameBytes: number;
    dataFrameBytes: number;
    bufferedBytes: number;
    pauseAtBytes: number;
  }) {
    this.socket = socket;
    this.limits = limits;
    socket.on('data', (chunk: Buffer) => {
      if (this.buffered + chunk.length > limits.bufferedBytes) {
        this.abort(new Error('pty_receive_buffer_too_large'));
        socket.destroy();
        return;
      }
      this.append(chunk);
      if (this.buffered >= limits.pauseAtBytes && this.hasCompleteFrame()) socket.pause();
      this.wake?.();
      this.wake = undefined;
    });
    socket.on('error', error => this.abort(error));
    socket.on('end', () => {
      this.ended = true;
      this.wake?.();
      this.wake = undefined;
    });
    socket.on('close', () => {
      this.ended = true;
      this.wake?.();
      this.wake = undefined;
    });
  }

  abort(error: Error): void {
    this.failure ??= error;
    this.wake?.();
    this.wake = undefined;
  }

  /** Quit must wake a pending read even when the PTY socket stays open. */
  bindAbort(signal: AbortSignal): () => void {
    const onAbort = () => this.abort(new Error('managed_console_closed'));
    signal.addEventListener('abort', onAbort, {once: true});
    if (signal.aborted) onAbort();
    return () => signal.removeEventListener('abort', onAbort);
  }

  throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }

  async next(): Promise<PtyFrame> {
    for (;;) {
      this.throwIfFailed();
      if (this.buffered >= 5) {
        const kind = this.buffer.toString('latin1', this.offset, this.offset + 1);
        const length = this.buffer.readUInt32BE(this.offset + 1);
        const maximum = kind === 'D' ? this.limits.dataFrameBytes : this.limits.controlFrameBytes;
        if (length > maximum) throw new Error('pty_frame_too_large');
        if (this.buffered >= 5 + length) {
          const frameBytes = 5 + length;
          const frameEnd = this.offset + frameBytes;
          const payloadView = this.buffered === frameBytes && frameEnd === this.buffer.length;
          const payloadBytes = this.buffer.subarray(this.offset + 5, frameEnd);
          const payload = payloadView ? payloadBytes : Buffer.from(payloadBytes);
          this.consume(frameBytes);
          // A partial next frame cannot be consumed until more bytes arrive. Resume
          // even when that partial frame is still large; bufferedBytes remains the cap.
          if (this.socket.isPaused() && !this.hasCompleteFrame()) this.socket.resume();
          return {kind, payload};
        }
      }
      if (this.ended) throw new Error('pty_stream_ended');
      await new Promise<void>(resolveWake => { this.wake = resolveWake; });
    }
  }

  private hasCompleteFrame(): boolean {
    if (this.buffered < 5) return false;
    const kind = this.buffer.toString('latin1', this.offset, this.offset + 1);
    const length = this.buffer.readUInt32BE(this.offset + 1);
    const maximum = kind === 'D' ? this.limits.dataFrameBytes : this.limits.controlFrameBytes;
    return length <= maximum && this.buffered >= 5 + length;
  }

  private append(chunk: Buffer): void {
    if (this.buffered === 0) {
      this.buffer = chunk;
      this.offset = 0;
      this.buffered = chunk.length;
      this.bufferOwned = false;
      return;
    }
    const required = this.buffered + chunk.length;
    if (!this.bufferOwned || this.offset + required > this.buffer.length) {
      if (this.bufferOwned && required <= this.buffer.length) {
        this.buffer.copyWithin(0, this.offset, this.offset + this.buffered);
      } else {
        const growthBase = this.bufferOwned ? this.buffer.length : this.buffered;
        const capacity = Math.min(this.limits.bufferedBytes,
          Math.max(required, Math.max(1024, growthBase * 2)));
        const grown = Buffer.allocUnsafe(capacity);
        this.buffer.copy(grown, 0, this.offset, this.offset + this.buffered);
        this.buffer = grown;
        this.bufferOwned = true;
      }
      this.offset = 0;
    }
    chunk.copy(this.buffer, this.offset + this.buffered);
    this.buffered += chunk.length;
  }

  private consume(length: number): void {
    this.offset += length;
    this.buffered -= length;
    if (this.buffered === 0) {
      this.buffer = Buffer.alloc(0);
      this.offset = 0;
      this.bufferOwned = false;
    }
  }
}
