// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import type {Socket} from 'node:net';

export type PtyFrame = {kind: string; payload: Buffer};

export class PtyFrameReader {
  private buffer = Buffer.alloc(0);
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
      if (this.buffer.length + chunk.length > limits.bufferedBytes) {
        this.abort(new Error('pty_receive_buffer_too_large'));
        socket.destroy();
        return;
      }
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
      if (this.buffer.length >= limits.pauseAtBytes && this.hasCompleteFrame()) socket.pause();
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
      if (this.buffer.length >= 5) {
        const kind = this.buffer.toString('latin1', 0, 1);
        const length = this.buffer.readUInt32BE(1);
        const maximum = kind === 'D' ? this.limits.dataFrameBytes : this.limits.controlFrameBytes;
        if (length > maximum) throw new Error('pty_frame_too_large');
        if (this.buffer.length >= 5 + length) {
          const payload = this.buffer.subarray(5, 5 + length);
          this.buffer = this.buffer.subarray(5 + length);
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
    if (this.buffer.length < 5) return false;
    const kind = this.buffer.toString('latin1', 0, 1);
    const length = this.buffer.readUInt32BE(1);
    const maximum = kind === 'D' ? this.limits.dataFrameBytes : this.limits.controlFrameBytes;
    return length <= maximum && this.buffer.length >= 5 + length;
  }
}
