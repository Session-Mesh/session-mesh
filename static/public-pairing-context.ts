// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {PublicAccountFetch} from './public-account-bearer.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';

const MAX_REPLY_BYTES = 256;
const ACCOUNT_ID = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const exact = (value: unknown): value is {pairing_account_id: string} =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 1 && Object.hasOwn(value, 'pairing_account_id') &&
  typeof (value as {pairing_account_id?: unknown}).pairing_account_id === 'string' &&
  ACCOUNT_ID.test((value as {pairing_account_id: string}).pairing_account_id);

/** An opaque, account-authorized runner pairing identity; never a storage namespace or QR label. */
export async function readPublicPairingAccount(fetcher: PublicAccountFetch, runner: RemoteRegistration,
  signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw signal.reason ?? new Error('pairing_context_aborted');
  const response = await fetcher('/coordination/v1/pairing-context', {method: 'POST', signal,
    headers: {'Content-Type': 'application/json', Accept: 'application/json'},
    body: JSON.stringify({registration_id: runner.registrationId, runner_id: runner.runnerId})});
  if (signal.aborted) throw signal.reason ?? new Error('pairing_context_aborted');
  if (response.status === 404) throw new PairingContextDisabled();
  if (response.status !== 200 || !response.body) throw new Error('pairing_context_unavailable');
  if (!response.headers.get('Cache-Control')?.toLowerCase().split(',').some(part => part.trim() === 'no-store'))
    throw new Error('pairing_context_invalid');
  const declared = response.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_REPLY_BYTES))
    throw new Error('pairing_context_invalid');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REPLY_BYTES) { await reader.cancel(); throw new Error('pairing_context_invalid'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (signal.aborted) throw signal.reason ?? new Error('pairing_context_aborted');
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new Error('pairing_context_invalid'); }
  if (!exact(parsed)) throw new Error('pairing_context_invalid');
  return parsed.pairing_account_id;
}

export class PairingContextDisabled extends Error {
  constructor() { super('pairing_context_disabled'); }
}
