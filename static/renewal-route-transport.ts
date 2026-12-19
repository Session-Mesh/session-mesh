// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Isolated integration only. The caller supplies the credential for its own
// role. The service derives the role from authentication, never from the body.
import type {TokenReader, PublicAccountFetch} from './public-account-bearer.ts';
import type {negotiateLabChannel} from './renewal-lab-channel.ts';

type Post = Parameters<typeof negotiateLabChannel>[1];
const routes = new Map<string, string>([
  ['/coordination-lab/v1/browser-renewal/capability', '/coordination/browser-renewal/v1/capability'],
  ['/coordination-lab/v1/browser-renewal/submit', '/coordination/browser-renewal/v1/submit'],
  ['/coordination-lab/v1/browser-renewal/receive', '/coordination/browser-renewal/v1/receive'],
]);

export function renewalTransport(issuer: string, read: TokenReader | (() => Promise<ReturnType<TokenReader>>),
  options: {enabled?: boolean; fetcher: PublicAccountFetch}): Post | null {
  if (options.enabled !== true) return null;
  const origin = new URL(issuer);
  if (origin.protocol !== 'https:' || origin.origin !== issuer) throw new TypeError('invalid_renewal_origin');
  const {fetcher} = options;
  return async (op, body, signal) => {
    const path = routes.get(op);
    if (!path || typeof body !== 'string' || !body.length || body.length > 512 ||
        new TextEncoder().encode(body).length > 512 || signal.aborted) throw new Error('invalid_renewal_request');
    const token = await read();
    if (!token || !Number.isFinite(token.expiresAt) || token.expiresAt <= Date.now() ||
        typeof token.accessToken !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token.accessToken) ||
        token.accessToken.length > 4096) throw new Error('renewal_credential_unavailable');
    signal.throwIfAborted();
    return fetcher(issuer + path, {method: 'POST', credentials: 'omit', redirect: 'error',
      cache: 'no-store', mode: 'cors', signal, body, headers: {
        Authorization: 'Bearer ' + token.accessToken, 'Content-Type': 'application/json', Accept: 'application/json',
      }});
  };
}
