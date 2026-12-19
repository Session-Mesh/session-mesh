// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {decodeBase64url32, sha256Bytes} from './local-pairing-v1.ts';
import {renewalTransport} from './renewal-route-transport.ts';

const browserFetch = () => globalThis.fetch.bind(globalThis);

/** Separate, opt-in adapter. The ordinary account routes never accept renewal requests. */
export function createPublicAccountRenewal(issuer: string, read: TokenReader,
  enabled: boolean, fetcher: PublicAccountFetch = browserFetch()) {
  return renewalTransport(issuer, read, {enabled, fetcher});
}

const ROUTES = new Set([
  '/discovery',
  '/coordination/v1/select',
  '/coordination/v1/submit',
  '/coordination/v1/receive',
  '/coordination/v1/pairing-context',
]);

export type BearerToken = Readonly<{accessToken: string; expiresAt: number}>;
export type TokenReader = () => BearerToken | null;
export type PublicAccountFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A fixed-route cross-origin transport for the signed-in account. It never carries cookies or retries writes. */
export function createPublicAccountBearerFetch(issuer: string, readToken: TokenReader,
  fetcher: PublicAccountFetch = browserFetch(), now: () => number = Date.now): PublicAccountFetch {
  return fixedRoutes(issuer, readToken, fetcher, now, ROUTES);
}

function fixedRoutes(issuer: string, readToken: TokenReader, fetcher: PublicAccountFetch,
  now: () => number, routes: ReadonlySet<string>): PublicAccountFetch {
  const origin = new URL(issuer);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' ||
      origin.search || origin.hash || issuer !== origin.origin) throw new TypeError('invalid_public_account_issuer');

  return async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, origin);
    if (url.origin !== origin.origin || url.search || url.hash || !routes.has(url.pathname))
      throw new TypeError('public_account_route_refused');
    if ((init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() !== 'POST')
      throw new TypeError('public_account_method_refused');
    const token = readToken();
    if (!token || !token.accessToken || token.expiresAt <= now()) throw new Error('public_account_token_expired');
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.has('Authorization') || headers.has('Cookie') || headers.has('X-ID-CSRF'))
      throw new TypeError('public_account_header_refused');
    headers.set('Authorization', `Bearer ${token.accessToken}`);
    return fetcher(url.href, {...init, method: 'POST', headers, credentials: 'omit', mode: 'cors',
      cache: 'no-store', redirect: 'error'});
  };
}

// One attempt per signed-in lifetime. After an uncertain write, only look up
// the original attempt. Never expose the general transport to the panel.
export function createAttachmentAttempt(issuer: string, read: TokenReader, lifetime: AbortSignal,
  fetcher: PublicAccountFetch = browserFetch()) {
  const prefix = '/runner-attachment/v1/';
  const post = fixedRoutes(issuer, read, fetcher, Date.now,
    new Set(['create','status','offer','relay-proof','proof-status','confirm','submit','finalize-pairing','binding-status'].map(op => prefix + op)));
  const attempt = crypto.randomUUID();
  let started = false;
  let busy = false;
  let id: string | undefined;
  let fingerprint = '';
  let received = false;
  let confirmed = false;
  let submitted = false;
  let attached = false;
  let publishing = false;
  let approvedKey = '';
  async function send(action: 'create' | 'status' | 'offer' | 'relay-proof' | 'proof-status' | 'confirm' | 'submit' | 'finalize-pairing' | 'binding-status',
    signal: AbortSignal, fields: Record<string, unknown> = {}) {
    const active = AbortSignal.any([signal, lifetime, AbortSignal.timeout(10000)]);
    active.throwIfAborted();
    const response = await post(prefix + action, {
      method: 'POST', signal: active, referrerPolicy: 'no-referrer',
      headers: {'Content-Type': 'application/json', Accept: 'application/json'},
      body: JSON.stringify(action === 'finalize-pairing' || action === 'binding-status' ? fields : id ? {request_id: id, ...fields} : {attempt_key: attempt}),
    });
    if ((response.status !== 200 && !(action === 'create' && response.status === 201)) ||
        !response.headers.get('cache-control')?.replace(/"(?:[^"\\]|\\.)*(?:"|$)/g, '""')
          .split(',').some(part => part.trim().toLowerCase() === 'no-store') ||
        response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
      throw Error('attachment_unavailable');
    const value = await response.json();
    active.throwIfAborted();
    if (action === 'finalize-pairing' || action === 'binding-status') {
      if (!value || Object.keys(value).sort().join(',') !== 'registration_id,runner_id,status' ||
          value.status !== 'published' || value.registration_id !== id || value.runner_id !== fingerprint)
        throw Error('binding_unconfirmed');
      return value;
    }
    if (action === 'proof-status') {
      if (value?.received !== true) throw Error('attachment_unverified');
      return value;
    }
    if (value?.status === 'attached' && (!confirmed || value.runner_id !== fingerprint))
      throw Error('attachment_mismatch');
    if (typeof value?.request_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.request_id) ||
        (id && value.request_id !== id)) throw Error('attachment_mismatch');
    if (value.status === 'attached' && submitted) attached = true;
    return value;
  }
  return {
    prepareBinding(text: string) {
      lifetime.throwIfAborted();
      if (!attached || !id || publishing || !approvedKey || text.length > 1024) throw Error('binding_unavailable');
      const binding = JSON.parse(text);
      if (!binding || Object.keys(binding).sort().join(',') !==
          'issuer,pairing_account_id,public_key,registration_id,runner_id,signature,subject,version' ||
          binding.version !== 1 || binding.issuer !== issuer || binding.registration_id !== id ||
          binding.runner_id !== fingerprint || binding.public_key !== approvedKey ||
          typeof binding.subject !== 'string' || !/^[!-~]{1,128}$/.test(binding.subject) ||
          typeof binding.signature !== 'string' || !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(binding.signature) ||
          typeof binding.pairing_account_id !== 'string') throw Error('binding_invalid');
      decodeBase64url32(binding.pairing_account_id);
      // The service verifies the signature and the authenticated subject before publication.
      let state: 'fresh' | 'pending' | 'uncertain' | 'done' = 'fresh';
      async function submit(action: 'finalize-pairing' | 'binding-status', signal: AbortSignal) {
        state = 'pending';
        try {
          await send(action, signal, binding);
          state = 'done';
        } catch (error) {
          state = 'uncertain';
          throw error;
        }
      }
      return {fingerprint, async publish(compared: string, signal: AbortSignal) {
        lifetime.throwIfAborted();
        signal.throwIfAborted();
        if (publishing || compared !== fingerprint) throw Error('binding_unconfirmed');
        publishing = true;
        await submit('finalize-pairing', signal);
      }, async check(signal: AbortSignal) {
        if (state !== 'uncertain') throw Error('binding_unavailable');
        await submit('binding-status', signal);
      }};
    },
    async begin(signal: AbortSignal): Promise<string> {
      if (busy) throw Error('attachment_busy');
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      if (id) return id;
      busy = true;
      const action = started ? 'status' : 'create';
      started = true;
      try {
        const value = await send(action, signal);
        lifetime.throwIfAborted();
        const key: string = value.request_id;
        id = key;
        return key;
      } finally { busy = false; }
    },
    async read(request: string, signal: AbortSignal): Promise<unknown> {
      if (!id || id !== request) throw Error('attachment_mismatch');
      return send('status', signal);
    },
    awaitingReceipt: () => !!fingerprint && !received,
    async relay(text: string | null, signal: AbortSignal): Promise<string> {
      if (!id || busy || confirmed || received || (text === null ? !fingerprint : !!fingerprint || text.length > 1024)) throw Error('attachment_unavailable');
      busy = true;
      try {
        if (text !== null) {
          const proof = JSON.parse(text);
          if (!proof || Object.keys(proof).sort().join(',') !== 'public_key,request_id,signature' ||
              proof.request_id !== id || typeof proof.public_key !== 'string' ||
              typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(proof.signature))
            throw Error('attachment_invalid_proof');
          const digest = await sha256Bytes(decodeBase64url32(proof.public_key));
          lifetime.throwIfAborted(); signal.throwIfAborted();
          fingerprint = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
          approvedKey = proof.public_key;
          await send('relay-proof', signal, {public_key: proof.public_key, signature: proof.signature});
        }
        await send('proof-status', signal, {key_fingerprint: fingerprint});
        received = true;
        return fingerprint;
      } finally { busy = false; }
    },
    async confirm(compared: string, signal: AbortSignal): Promise<void> {
      if (!received || busy || compared !== fingerprint || submitted) throw Error('attachment_unverified');
      busy = true;
      try {
        // Only a matching choice acknowledged by the server permits submission.
        // A lost confirmation receipt requires observation, never a repeated choice.
        if (confirmed) throw Error('attachment_uncertain');
        confirmed = true;
        const choice = await send('confirm', signal, {key_fingerprint: fingerprint}).catch(() =>
          // Read the same request once after a lost reply. Never repeat the choice.
          send('status', signal));
        if (Object.keys(choice).sort().join(',') !== 'expires_at,request_id,status' ||
            choice.status !== 'checking' || !Number.isSafeInteger(choice.expires_at) ||
            choice.expires_at <= Date.now() / 1000) throw Error('attachment_unavailable');
        submitted = true;
        await send('submit', signal);
      } finally { busy = false; }
    },
    async offer(signal: AbortSignal): Promise<string> {
      if (!id) throw Error('attachment_missing');
      const value = await send('offer', signal);
      if (Object.keys(value).sort().join(',') !== 'challenge,expires_at,issuer,request_id,version' ||
          value.version !== 1 || value.issuer !== issuer || !Number.isSafeInteger(value.expires_at) ||
          value.expires_at <= Date.now() / 1000 || typeof value.challenge !== 'string' ||
          !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value.challenge))
        throw Error('attachment_offer_invalid');
      return JSON.stringify(value);
    },
  };
}
