// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {isExactRunnerSession} from './runner-output-source.ts';
import type {ExactRunnerSession} from './runner-output-source.ts';

export type InteractiveWireChannel = Pick<RTCDataChannel, 'readyState' | 'send' | 'close'>;
export type RunnerResizeResult = {accepted: boolean; rows: number; cols: number;
  owner: 'you' | 'other' | 'none'};
export type RunnerSizeReport = Pick<RunnerResizeResult, 'rows' | 'cols' | 'owner'>;
type Pending = {kind: 'request' | 'input' | 'resize'; seq: number | null;
  size?: {rows: number; cols: number};
  resolve(value: boolean | RunnerResizeResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>};
const MAX_REPLY_FRAME = 2048;
const MAX_REQUEST_FRAME = 12_288; // 8 KiB of input encoded as base64url plus the fixed envelope.
const MAX_INPUT = 8192;
const MAX_SEQ = 2147483647;
const MAX_DIMENSION = 1000;
const size = (text: string) => new TextEncoder().encode(text).byteLength;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const dimension = (value: number, maximum = MAX_DIMENSION) =>
  Number.isSafeInteger(value) && value >= 2 && value <= maximum;
const encode = (data: Uint8Array): string => btoa(String.fromCharCode(...data))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

/** Direct control on an already signed, ready, exact-selected DataChannel. Never retries uncertain writes. */
export function createRunnerInteractiveControl(channel: InteractiveWireChannel, session: ExactRunnerSession,
  signal: AbortSignal) {
  if (!isExactRunnerSession(session) || signal.aborted || channel.readyState !== 'open')
    throw new TypeError('runner_interactive_scope_invalid');
  let state: 'idle' | 'waiting' | 'granted' | 'closed' = 'idle';
  let pending: Pending | null = null, nextInputSeq = 1, nextResizeSeq = 1;
  let sizeListener: ((size: RunnerSizeReport, beforeResizeAck: boolean) => void) | null = null;
  const unavailable = () => new Error('runner_interactive_unavailable');
  const close = () => {
    if (state === 'closed') return;
    state = 'closed';
    sizeListener = null;
    signal.removeEventListener('abort', close);
    const former = pending; pending = null;
    if (former) { clearTimeout(former.timer); former.reject(unavailable()); }
    try { if (channel.readyState !== 'closed') channel.close(); }
    catch { /* The owning output source still disposes its DataChannel and PTY listener. */ }
  };
  signal.addEventListener('abort', close, {once: true});
  const send = (frame: Record<string, unknown>, kind: Pending['kind'], seq: number | null,
    timeout: number): Promise<boolean | RunnerResizeResult> => {
    if (state === 'closed' || pending || channel.readyState !== 'open') throw unavailable();
    const text = JSON.stringify(frame);
    if (size(text) > MAX_REQUEST_FRAME) throw new TypeError('runner_interactive_frame_too_large');
    return new Promise<boolean | RunnerResizeResult>((resolve, reject) => {
      const timer = setTimeout(close, timeout);
      pending = {kind, seq, resolve, reject, timer,
        ...(kind === 'resize' ? {size: {rows: frame.rows as number, cols: frame.cols as number}} : {})};
      try { channel.send(text); }
      catch { close(); }
    });
  };
  const settle = (value: boolean | RunnerResizeResult) => {
    const current = pending;
    if (!current) { close(); throw new TypeError('runner_interactive_unexpected'); }
    pending = null; clearTimeout(current.timer); current.resolve(value);
  };
  return {
    get state() { return state; },
    close,
    setSizeListener(listener: ((size: RunnerSizeReport, beforeResizeAck: boolean) => void) | null): void {
      if (state !== 'granted') throw unavailable();
      sizeListener = listener;
    },
    request(): Promise<boolean> {
      if (state !== 'idle') throw new TypeError('runner_interactive_already_requested');
      state = 'waiting';
      try { return send({v: 3, t: 'interactive_request', name: session.name, created: session.created},
        'request', null, 90_000) as Promise<boolean>; }
      catch (error) { close(); throw error; }
    },
    input(data: Uint8Array): Promise<boolean> {
      if (state !== 'granted') throw new TypeError('runner_interactive_not_granted');
      if (pending) throw unavailable();
      if (!(data instanceof Uint8Array) || data.byteLength < 1 || data.byteLength > MAX_INPUT ||
          nextInputSeq > MAX_SEQ) throw new TypeError('runner_interactive_input_invalid');
      const seq = nextInputSeq;
      return send({v: 3, t: 'input', seq, data: encode(data)}, 'input', seq, 10_000) as Promise<boolean>;
    },
    resize(rows: number, cols: number): Promise<RunnerResizeResult> {
      if (state !== 'granted') throw new TypeError('runner_interactive_not_granted');
      if (pending) throw unavailable();
      if (!dimension(rows) || !dimension(cols) || nextResizeSeq > MAX_SEQ)
        throw new TypeError('runner_interactive_size_invalid');
      const seq = nextResizeSeq;
      return send({v: 3, t: 'resize', seq, rows, cols}, 'resize', seq, 10_000) as Promise<RunnerResizeResult>;
    },
    /** Called only by the single DataChannel listener after proof/ready; false means this is an output frame. */
    receive(text: string): boolean {
      if (state === 'closed') return false;
      if (typeof text !== 'string' || size(text) > MAX_REPLY_FRAME) { close(); throw new TypeError('runner_interactive_frame_invalid'); }
      let frame: unknown;
      try { frame = JSON.parse(text); }
      catch { return false; }
      if (!object(frame) || frame.v !== 3) return false;
      if (state === 'granted' && frame.t === 'size_report') {
        if (!exact(frame, ['v', 't', 'name', 'created', 'rows', 'cols', 'owner']) ||
            frame.name !== session.name || frame.created !== session.created ||
            !dimension(frame.rows as number, 65535) || !dimension(frame.cols as number, 65535) ||
            !['you', 'other', 'none'].includes(frame.owner as string)) {
          close(); throw new TypeError('runner_interactive_frame_invalid');
        }
        try { sizeListener?.({rows: frame.rows as number,
          cols: frame.cols as number, owner: frame.owner as RunnerResizeResult['owner']},
        pending?.kind === 'resize'); }
        catch { close(); throw new TypeError('runner_interactive_frame_invalid'); }
        return true;
      }
      const current = pending;
      if (state === 'waiting' && current?.kind === 'request') {
        if (frame.t === 'interactive_granted' && exact(frame, ['v', 't', 'name', 'created']) &&
            frame.name === session.name && frame.created === session.created) {
          state = 'granted'; settle(true); return true;
        }
        if (frame.t === 'interactive_refused' && exact(frame, ['v', 't', 'reason']) &&
            typeof frame.reason === 'string' && frame.reason.length <= 64) {
          settle(false); close(); return true;
        }
      } else if (state === 'granted' && current && current.seq !== null) {
        const expected = current.kind === 'input' ? 'input_ack' : 'resize_ack';
        const keys = current.kind === 'input' ? ['v', 't', 'seq', 'accepted'] :
          frame.accepted === false ? ['v', 't', 'seq', 'rows', 'cols', 'accepted',
            'actual_rows', 'actual_cols', 'owner'] : ['v', 't', 'seq', 'rows', 'cols', 'accepted'];
        if (frame.t === expected && exact(frame, keys) && frame.seq === current.seq &&
            typeof frame.accepted === 'boolean' &&
            (current.kind !== 'resize' || (dimension(frame.rows as number) && dimension(frame.cols as number) &&
              frame.rows === current.size?.rows && frame.cols === current.size?.cols &&
              (frame.accepted || (dimension(frame.actual_rows as number, 65535) &&
                dimension(frame.actual_cols as number, 65535) && ['you', 'other', 'none'].includes(frame.owner as string)))))) {
          if (current.kind === 'resize') nextResizeSeq++;
          else if (frame.accepted) nextInputSeq++;
          settle(current.kind === 'resize' ? {accepted: frame.accepted,
            rows: frame.accepted ? frame.rows as number : frame.actual_rows as number,
            cols: frame.accepted ? frame.cols as number : frame.actual_cols as number,
            owner: frame.accepted ? 'you' : frame.owner as RunnerResizeResult['owner']} : frame.accepted);
          // A size claim can lose to another native owner without revoking the
          // selected PTY. Input rejection remains an uncertain terminal write.
          if (!frame.accepted && current.kind !== 'resize') close();
          return true;
        }
      }
      close(); throw new TypeError('runner_interactive_frame_invalid');
    },
  };
}
