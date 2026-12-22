// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {UnapprovedPrompt} from './managed-v1-consent.ts';
import {isUnfinishedChoice} from './managed-v1-selection.ts';
import {CoordinationError, InvitationHttpError, type RunnerCoordination} from '../../static/runner-coordination-client.ts';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {request} from 'node:https';
import {isAbsolute} from 'node:path';
import {X509Certificate, createPrivateKey} from 'node:crypto';

type Identity = Readonly<{origin: string; certificatePath: string; privateKeyPath: string}>;
const unavailable = (): never => { throw new Error('runner_credential_unavailable'); };

export function machineIdentity(input: unknown, coordinator: URL): Identity {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return unavailable();
  const row = input as Record<string, unknown>;
  if (Object.keys(row).length !== 3 || typeof row.origin !== 'string' ||
      typeof row.certificatePath !== 'string' || !isAbsolute(row.certificatePath) ||
      typeof row.privateKeyPath !== 'string' || !isAbsolute(row.privateKeyPath)) return unavailable();
  const url = new URL(row.origin);
  if (url.protocol !== 'https:' || url.hostname !== coordinator.hostname ||
      url.origin !== row.origin || url.origin === coordinator.origin) return unavailable();
  return {origin: url.origin, certificatePath: row.certificatePath, privateKeyPath: row.privateKeyPath};
}

async function material(path: string, privateFile: boolean): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 65536 ||
        (privateFile && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) return unavailable();
    return await file.readFile();
  } finally { await file.close(); }
}

export function parseLease(body: string): string {
  const value = JSON.parse(body);
  if (!value || Object.keys(value).length !== 3 || value.token_type !== 'Bearer' ||
      value.expires_in !== 300 || typeof value.access_token !== 'string' ||
      !/^[A-Za-z0-9._~+/-]{1,4096}=*$/.test(value.access_token) || value.access_token.length > 4096)
    return unavailable();
  return value.access_token;
}

export async function issueCredential(identity: Identity, dtls: X509Certificate,
  signal?: AbortSignal): Promise<string> {
  try {
    const cert = await material(identity.certificatePath, false);
    const key = createPrivateKey(await material(identity.privateKeyPath, true));
    if (dtls.checkPrivateKey(key) || !new X509Certificate(cert).checkPrivateKey(key)) return unavailable();
    const attempt = () => {
      const timeout = AbortSignal.timeout(10000);
      const bounded = signal ? AbortSignal.any([timeout, signal]) : timeout;
      bounded.throwIfAborted();
      return new Promise<string | number>((resolve, reject) => {
        const fail = () => reject(new Error('runner_credential_unavailable'));
        const req = request(new URL('/runner-auth/v1/credential', identity.origin), {
          agent: false, method: 'POST', cert, key: key.export({format: 'pem', type: 'pkcs8'}),
          rejectUnauthorized: true, minVersion: 'TLSv1.2', signal: bounded,
          headers: {'Content-Type': 'application/json', 'Content-Length': 2, Accept: 'application/json'},
        }, response => {
          response.on('error', fail);
          const values = response.headersDistinct['retry-after'];
          const retry = response.statusCode === 429 && values?.length === 1 &&
            /^[1-9][0-9]{0,2}$/.test(values[0]) && Number(values[0]) <= 300;
          if (!retry && (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] ?? '') ||
              !response.headers['cache-control']?.split(',').some(v => v.trim().toLowerCase() === 'no-store'))) {
            response.destroy(); return fail();
          }
          let length = 0;
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => {
            length += chunk.length;
            if (length > 8192) { response.destroy(); fail(); }
            else if (!retry) chunks.push(chunk);
          });
          response.on('end', () => {
            if (!response.complete) return fail();
            if (retry) return resolve(Number(values[0]));
            try { resolve(parseLease(Buffer.concat(chunks).toString('utf8'))); }
            catch { fail(); }
          });
        });
        req.on('error', fail);
        req.end('{}');
      });
    };
    const first = await attempt();
    if (typeof first === 'string') return first;
    await delay(first * 1000, undefined, {signal});
    const second = await attempt();
    return typeof second === 'string' ? second : unavailable();
  } catch { return unavailable(); }
}

// Check only between calls. A request in flight retains its original client.
// A failed or uncertain issuance is terminal, even if a caller asks again.
// Cancellation during issuance also fails: its outcome may already be unknown.
export function idleLease<T>(issue: () => Promise<T>, now = () => performance.now()) {
  let current: Promise<T> | undefined;
  let renewAt = Infinity;
  return () => {
    const started = now();
    if (!current || started >= renewAt) {
      renewAt = Infinity;
      current = Promise.resolve().then(issue).then(value => {
        renewAt = now() + 240_000;
        return value;
      });
    }
    return current;
  };
}

export type Pause = (ms: number, signal: AbortSignal) => Promise<void>;
export const waitForNetwork: Pause = (ms, signal) => delay(ms, undefined, {signal});

function temporaryPollFailure(error: unknown) {
  if (!(error instanceof CoordinationError) || error.operation !== 'invite') return false;
  const cause = error.cause;
  if (cause instanceof InvitationHttpError) return cause.diagnostic === 'invite_gateway_unavailable';
  if (cause instanceof DOMException && cause.name === 'TimeoutError') return true;
  if (!(cause instanceof TypeError) || !(cause.cause instanceof Error)) return false;
  const code = (cause.cause as NodeJS.ErrnoException).code;
  return !!code && ['ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
    'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code);
}

export function distinctInvites(coordination: RunnerCoordination): RunnerCoordination {
  let last: string | null = null;
  return {...coordination, async invite(...args) {
    const id = await coordination.invite(...args);
    if (id !== null && id === last) throw new Error('coordination_invite_response_invalid');
    if (id !== null) last = id;
    return id;
  }};
}

// A fresh invitation after a completed or abandoned choice never repeats accept or submit.
export async function serveConnections(persistent: boolean, signal: AbortSignal | undefined,
  attach: () => Promise<void>, reset: () => void, onAbandoned?: (error: Error) => void): Promise<void> {
  while (!signal?.aborted) {
    try { await attach(); }
    catch (error) {
      if (persistent && signal?.aborted && error instanceof CoordinationError &&
          error.operation === 'invite' && error.cause === signal.reason) return;
      if (!persistent || (!isUnfinishedChoice(error) && !(error instanceof UnapprovedPrompt))) throw error;
      onAbandoned?.(error);
    }
    if (!persistent || signal?.aborted) return;
    reset();
  }
}

// A long selection can cross the renewal boundary. Keep the selection and
// sequence unchanged and never reissue an operation after failure.
export function leasedCoordination(issue: () => Promise<RunnerCoordination>,
  now = () => performance.now()): RunnerCoordination {
  return coordinationFromLease(idleLease(issue, now));
}

export function coordinationFromLease(client: () => Promise<RunnerCoordination>, pause?: Pause): RunnerCoordination {
  return {
    async invite(...args) {
      // Resolve once. A retry of this read must never trigger credential issuance.
      const coordination = await client();
      const signal = args[2];
      let backoff = 1000;
      for (;;) {
        if (signal?.aborted) throw new CoordinationError('invite', true, signal.reason);
        try {
          return await coordination.invite(...args);
        } catch (error) {
          if (!pause || !signal || signal.aborted || !temporaryPollFailure(error)) throw error;
          try { await pause(backoff, signal); }
          catch (interrupted) {
            if (signal.aborted) throw new CoordinationError('invite', true, signal.reason);
            throw interrupted;
          }
          backoff = Math.min(30000, backoff * 2);
        }
      }
    },
    async accept(...args) { return (await client()).accept(...args); },
    async submit(...args) { return (await client()).submit(...args); },
    async receive(...args) { return (await client()).receive(...args); },
  };
}
