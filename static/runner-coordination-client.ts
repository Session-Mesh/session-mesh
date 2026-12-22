/* SPDX-License-Identifier: AGPL-3.0-or-later; Copyright (c) 2026 Atacama <contact@atacama.tech> */

export type CoordinationMessage = { sequence: number; message: unknown };

export type RunnerCoordination = {
  invite(runnerId: string, registrationId: string, signal?: AbortSignal): Promise<string | null>;
  accept(id: string, signal?: AbortSignal): Promise<string | null>;
  submit(id: string, sequence: number, message: unknown, signal?: AbortSignal): Promise<void>;
  receive(id: string, after: number, signal?: AbortSignal): Promise<CoordinationMessage[]>;
};

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_RESPONSE_BYTES = 131_072;
const MAX_REQUEST_BYTES = 16_384;
const MAX_RECEIVED_MESSAGES = 1_000;
const SELECTION_TIMEOUT_MS = 30_000;
const ACCEPT_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 30_000;
const SHA256_PIN = /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i;

export class InvitationHttpError extends Error {
  readonly diagnostic: 'invite_gateway_unavailable' | 'invite_access_refused' | 'invite_http_error';
  constructor(response: Response) {
    super('invitation_http_failure');
    const status = response.status;
    this.diagnostic = [502, 503, 504].includes(status) && !response.headers.has('retry-after')
      ? 'invite_gateway_unavailable'
      : status === 401 || status === 403 ? 'invite_access_refused' : 'invite_http_error';
  }
}

export class CoordinationError extends Error {
  readonly operation: string;
  readonly outcomeUnknown: boolean;

  constructor(operation: string, outcomeUnknown: boolean, cause?: unknown) {
    super(`coordination_${operation}_failed${outcomeUnknown ? '_outcome_unknown' : ''}`, { cause });
    this.name = 'CoordinationError';
    this.operation = operation;
    this.outcomeUnknown = outcomeUnknown;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function identifier(value: string, field: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new TypeError(`invalid_${field}`);
  }
  return value;
}

function sequence(value: number, field: string, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) throw new TypeError(`invalid_${field}`);
  return value;
}

async function readJson(response: Response): Promise<unknown> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
    throw new Error('coordination_response_too_large');
  }
  if (response.body === null) throw new Error('coordination_response_missing');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('coordination_response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}

function encodeBody(body: unknown): string {
  const text = JSON.stringify(body);
  if (text === undefined) throw new TypeError('coordination_request_invalid');
  if (new TextEncoder().encode(text).byteLength > MAX_REQUEST_BYTES) throw new TypeError('coordination_request_too_large');
  return text;
}

export function createRunnerCoordination(baseUrl: string | URL, bearer: string, fetcher: FetchLike = fetch): RunnerCoordination {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new TypeError('coordination_url_invalid');
  }
  if (bearer.length < 1 || bearer.length > 4096 || /[\r\n]/.test(bearer)) throw new TypeError('runner_bearer_invalid');
  const root = new URL('/coordination/v1/', base);

  async function post<T>(
    operation: string,
    path: string,
    body: unknown,
    parse: (value: unknown) => T,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const encodedBody = encodeBody(body);
    let response: Response;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      response = await fetcher(new URL(path, root), {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: encodedBody,
        signal: combined,
        redirect: 'error',
      });
    } catch (error) {
      throw new CoordinationError(operation, true, error);
    }
    if (response.status !== 200) {
      try { await response.body?.cancel(); } catch { /* Discard an untrusted error body. */ }
      throw new CoordinationError(operation, true, operation === 'invite' ? new InvitationHttpError(response) : undefined);
    }
    try {
      return parse(await readJson(response));
    } catch (error) {
      throw new CoordinationError(operation, true, error);
    }
  }

  return {
    async invite(runnerId, registrationId, signal) {
      return post('invite', 'invite', { runner_id: identifier(runnerId, 'runner_id'), registration_id: identifier(registrationId, 'registration_id') }, value => {
        const result = record(value);
        if (!result || !exactKeys(result, ['id']) || !(result.id === null || (typeof result.id === 'string' && result.id.length > 0 && result.id.length <= 512))) {
          throw new Error('coordination_invite_response_invalid');
        }
        return result.id;
      }, SELECTION_TIMEOUT_MS, signal);
    },
    async accept(id, signal) {
      return post('accept', 'accept', { id: identifier(id, 'id') }, value => {
        const result = record(value);
        if (!result || result.status !== 'accepted') throw new Error('coordination_accept_response_invalid');
        if (exactKeys(result, ['status'])) return null;
        if (!exactKeys(result, ['status', 'browser_sha256']) || typeof result.browser_sha256 !== 'string' ||
            !SHA256_PIN.test(result.browser_sha256)) throw new Error('coordination_accept_response_invalid');
        return result.browser_sha256.toUpperCase();
      }, ACCEPT_TIMEOUT_MS, signal);
    },
    async submit(id, seq, message, signal) {
      return post('submit', 'submit', { id: identifier(id, 'id'), sequence: sequence(seq, 'sequence', 0), message }, value => {
        const result = record(value);
        if (!result || !exactKeys(result, ['status']) || result.status !== 'accepted') throw new Error('coordination_submit_response_invalid');
      }, REQUEST_TIMEOUT_MS, signal);
    },
    async receive(id, after, signal) {
      return post('receive', 'receive', { id: identifier(id, 'id'), after: sequence(after, 'after', -1) }, value => {
        if (!Array.isArray(value) || value.length > MAX_RECEIVED_MESSAGES) throw new Error('coordination_receive_response_invalid');
        return value.map(item => {
          const result = record(item);
          if (!result || !exactKeys(result, ['sequence', 'message']) || !Number.isSafeInteger(result.sequence) || (result.sequence as number) < 0) {
            throw new Error('coordination_receive_response_invalid');
          }
          return { sequence: result.sequence as number, message: result.message };
        });
      }, REQUEST_TIMEOUT_MS, signal);
    },
  };
}
