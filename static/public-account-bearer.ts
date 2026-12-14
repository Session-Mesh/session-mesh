// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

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
  fetcher: PublicAccountFetch = globalThis.fetch.bind(globalThis), now: () => number = Date.now): PublicAccountFetch {
  const origin = new URL(issuer);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' ||
      origin.search || origin.hash || issuer !== origin.origin) throw new TypeError('invalid_public_account_issuer');

  return async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, origin);
    if (url.origin !== origin.origin || url.search || url.hash || !ROUTES.has(url.pathname))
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
