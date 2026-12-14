// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** Controls are accepted only after signed pairing, ready and exact session selection. */
export const MAX_INTERACTIVE_INPUT_BYTES = 8 * 1024;
export const MAX_INTERACTIVE_CONTROL_BYTES = 16 * 1024;
export const MAX_INTERACTIVE_SEQUENCE = 0x7fffffff; // Native PTY ACK uses signed int32.

export type InteractiveControl =
  | Readonly<{v: 3; t: 'interactive_request'; name: string; created: number}>
  | Readonly<{v: 3; t: 'input'; seq: number; data: string; bytes: Buffer}>
  | Readonly<{v: 3; t: 'resize'; seq: number; rows: number; cols: number}>;

const exact = (row: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
const seq = (value: unknown) => Number.isSafeInteger(value) &&
  (value as number) >= 1 && (value as number) <= MAX_INTERACTIVE_SEQUENCE;
const geometry = (value: unknown) => Number.isInteger(value) &&
  (value as number) >= 2 && (value as number) <= 1000;

/** No JSON aliases, extra fields, padded base64 or oversized strings cross this boundary. */
export function parseInteractiveControl(value: unknown): InteractiveControl {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('interactive_frame_invalid');
  const row = value as Record<string, unknown>;
  if (row.v !== 3) throw new Error('interactive_frame_invalid');
  if (row.t === 'interactive_request' && exact(row, ['v', 't', 'name', 'created']) &&
      typeof row.name === 'string' && Buffer.byteLength(row.name, 'utf8') >= 1 &&
      Buffer.byteLength(row.name, 'utf8') <= 128 &&
      typeof row.created === 'number' && Number.isFinite(row.created) && row.created > 0)
    return {v: 3, t: 'interactive_request', name: row.name, created: row.created};
  if (row.t === 'resize' && exact(row, ['v', 't', 'seq', 'rows', 'cols']) &&
      seq(row.seq) && geometry(row.rows) && geometry(row.cols))
    return {v: 3, t: 'resize', seq: row.seq as number,
      rows: row.rows as number, cols: row.cols as number};
  if (row.t === 'input' && exact(row, ['v', 't', 'seq', 'data']) && seq(row.seq) &&
      typeof row.data === 'string' && /^[A-Za-z0-9_-]{1,10923}$/.test(row.data)) {
    const bytes = Buffer.from(row.data, 'base64url');
    if (bytes.length >= 1 && bytes.length <= MAX_INTERACTIVE_INPUT_BYTES &&
        bytes.toString('base64url') === row.data)
      return {v: 3, t: 'input', seq: row.seq as number, data: row.data, bytes};
  }
  throw new Error('interactive_frame_invalid');
}

export function parseInteractiveMessage(data: unknown): InteractiveControl {
  if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > MAX_INTERACTIVE_CONTROL_BYTES)
    throw new Error('interactive_frame_invalid');
  let value: unknown;
  try { value = JSON.parse(data); }
  catch { throw new Error('interactive_frame_invalid'); }
  return parseInteractiveControl(value);
}
