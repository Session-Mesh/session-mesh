// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {PublicAccountFetch} from './public-account-bearer.ts';
import type {RunnerSelection, ScopedSignaling, SignalEvent} from './browser-runner-follow.ts';
import {parseSignalMessage} from './runner-signaling-v1.ts';
import type {SignalMessage} from './runner-signaling-v1.ts';

const MAX_REPLY_BYTES = 131_072;
const selectionId = (value: string): boolean => typeof value === 'string' &&
  /^[A-Za-z0-9_-]{43}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('runner_signal_reply_invalid');
  const declared = response.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_REPLY_BYTES))
    throw new Error('runner_signal_reply_invalid');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REPLY_BYTES) {
        // Some streams never settle cancel(); the oversized reply must fail now.
        void reader.cancel().catch(() => {});
        throw new Error('runner_signal_reply_invalid');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new Error('runner_signal_reply_invalid'); }
}

/** Use a bearer fetch scoped to the issuer and exact v1 routes; no cookie or legacy pin. */
export function createPublicRunnerSignaling(fetcher: PublicAccountFetch,
  selection: RunnerSelection): ScopedSignaling {
  if (!selectionId(selection?.id)) throw new TypeError('runner_selection_invalid');
  const id = selection.id;
  const post = (path: '/coordination/v1/submit' | '/coordination/v1/receive', body: unknown,
    signal: AbortSignal) => fetcher(path, {method: 'POST', signal,
    headers: {'Content-Type': 'application/json', Accept: 'application/json'},
    body: JSON.stringify(body)});
  return {
    async submit(sequence: number, message: SignalMessage, signal: AbortSignal): Promise<void> {
      if (!Number.isSafeInteger(sequence) || sequence < 0 || signal.aborted)
        throw new TypeError('runner_signal_sequence_invalid');
      const wire = parseSignalMessage(message);
      const response = await post('/coordination/v1/submit', {id, sequence, message: wire}, signal);
      if (signal.aborted || response.status !== 200) throw new Error('runner_signal_submit_unavailable');
      const value = await boundedJson(response);
      if (!object(value) || !exact(value, ['status']) || value.status !== 'accepted')
        throw new Error('runner_signal_submit_invalid');
    },
    async receive(after: number, signal: AbortSignal): Promise<readonly SignalEvent[]> {
      if (!Number.isSafeInteger(after) || after < -1 || signal.aborted)
        throw new TypeError('runner_signal_sequence_invalid');
      const response = await post('/coordination/v1/receive', {id, after}, signal);
      if (signal.aborted || response.status !== 200) throw new Error('runner_signal_receive_unavailable');
      const value = await boundedJson(response);
      if (!Array.isArray(value) || value.length > 34) throw new Error('runner_signal_batch_invalid');
      return value.map(event => {
        if (!object(event) || !exact(event, ['sequence', 'message']) ||
            !Number.isSafeInteger(event.sequence) || (event.sequence as number) < 0)
          throw new Error('runner_signal_event_invalid');
        return {sequence: event.sequence as number, message: parseSignalMessage(event.message)};
      });
    },
  };
}
