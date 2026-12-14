// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/**
 * Optional public-site account sign-in. Nothing calls this module unless a future integration explicitly opts in;
 * the server contract remains disabled by default until its issuer and CORS policy are approved.
 */

export const PUBLIC_ACCOUNT_AUTH_ENABLED = false;

const PENDING_KEY = 'mesh.public-account-auth.pending.v1';
const RESPONSE_PARAMETERS = new Set(['code', 'state', 'iss', 'error', 'error_description', 'error_uri']);
const TOKEN_TYPE = 'Bearer';
const MAX_TOKEN_LIFETIME_SECONDS = 86_400;

export type PublicAuthConfig = Readonly<{
  /** Must be set true by an explicitly approved integration. */
  enabled: boolean;
  /** Exact HTTPS issuer origin, with no path, query, fragment, credentials, or trailing slash. */
  issuer: string;
  clientId: string;
  /** Exact registered HTTPS callback URI. OAuth redirect URIs cannot contain a fragment. */
  redirectUri: string;
}>;

export type PublicAccessToken = Readonly<{
  accessToken: string;
  tokenType: typeof TOKEN_TYPE;
  expiresAt: number;
}>;

export type AuthBrowser = Readonly<{
  location: Readonly<{ href: string; assign(url: string): void }>;
  history: Readonly<{ replaceState(data: unknown, unused: string, url?: string | URL | null): void }>;
  transactionStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  crypto: Pick<Crypto, 'getRandomValues' | 'subtle'>;
  tokenRequest?: (input: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}>;

type PendingTransaction = Readonly<{
  state: string;
  verifier: string;
  clientId: string;
  redirectUri: string;
  issuer: string;
}>;

function httpsUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('public_account_invalid_url'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('public_account_insecure_url');
  return url;
}

function checkedConfig(config: PublicAuthConfig): { issuer: string; authorize: URL; token: URL; redirectUri: string } {
  if (config.enabled !== true) throw new Error('public_account_auth_disabled');
  if (!config.clientId || config.clientId.trim() !== config.clientId) throw new Error('public_account_invalid_client_id');
  const issuer = httpsUrl(config.issuer);
  if (issuer.pathname !== '/' || issuer.search || issuer.hash || config.issuer !== issuer.origin) throw new Error('public_account_invalid_issuer');
  const redirect = httpsUrl(config.redirectUri);
  if (redirect.hash || config.redirectUri !== redirect.href) throw new Error('public_account_invalid_redirect_uri');
  const queryKeys = new Set<string>();
  for (const [key] of redirect.searchParams) {
    if (queryKeys.has(key) || RESPONSE_PARAMETERS.has(key) || key === 'response_type')
      throw new Error('public_account_ambiguous_redirect_uri');
    queryKeys.add(key);
  }
  return { issuer: issuer.origin, authorize: new URL('/app-auth/authorize', issuer.origin),
    token: new URL('/app-auth/token', issuer.origin), redirectUri: redirect.href };
}

/** Validate before enabling sign-in controls; callback completion performs its own post-cleanup validation. */
export function validatePublicAuthConfig(config: PublicAuthConfig): void {
  checkedConfig(config);
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sha256(value: string, crypto: AuthBrowser['crypto']): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  return base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

function randomVerifier(crypto: AuthBrowser['crypto']): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Start an Authorization Code + PKCE S256 redirect. The verifier and state are tab-scoped and one-shot. */
export async function beginPublicAccountSignIn(config: PublicAuthConfig, browser: AuthBrowser): Promise<void> {
  const checked = checkedConfig(config);
  const state = randomVerifier(browser.crypto);
  const verifier = randomVerifier(browser.crypto);
  const challenge = await sha256(verifier, browser.crypto);
  const pending: PendingTransaction = { state, verifier, clientId: config.clientId,
    redirectUri: checked.redirectUri, issuer: checked.issuer };
  browser.transactionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  checked.authorize.searchParams.set('client_id', config.clientId);
  checked.authorize.searchParams.set('redirect_uri', checked.redirectUri);
  checked.authorize.searchParams.set('response_type', 'code');
  checked.authorize.searchParams.set('state', state);
  checked.authorize.searchParams.set('code_challenge', challenge);
  checked.authorize.searchParams.set('code_challenge_method', 'S256');
  browser.location.assign(checked.authorize.href);
}

function uniqueParams(url: URL): Map<string, string> {
  const values = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (values.has(key)) throw new Error('public_account_ambiguous_callback');
    values.set(key, value);
  }
  return values;
}

function uriWithoutResponseParameters(url: URL): string {
  const query = url.search.slice(1);
  const kept = query ? query.split('&').filter(part => {
    const key = new URLSearchParams(part).keys().next().value;
    return key === undefined || !RESPONSE_PARAMETERS.has(key);
  }) : [];
  const credentials = url.username || url.password
    ? `${url.username}${url.password ? `:${url.password}` : ''}@` : '';
  return `${url.protocol}//${credentials}${url.host}${url.pathname}${kept.length ? `?${kept.join('&')}` : ''}${url.hash}`;
}

function clearResponseUrl(browser: AuthBrowser, url: URL): void {
  const clean = uriWithoutResponseParameters(url);
  const cleanUrl = new URL(clean);
  browser.history.replaceState(null, '', `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`);
}

function consumePending(browser: AuthBrowser): PendingTransaction | null {
  const raw = browser.transactionStorage.getItem(PENDING_KEY);
  // Remove before parsing or any network request: even malformed or mismatched callbacks cannot be replayed.
  browser.transactionStorage.removeItem(PENDING_KEY);
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.state !== 'string' || typeof record.verifier !== 'string' || typeof record.clientId !== 'string'
      || typeof record.redirectUri !== 'string' || typeof record.issuer !== 'string') return null;
    return { state: record.state, verifier: record.verifier, clientId: record.clientId,
      redirectUri: record.redirectUri, issuer: record.issuer };
  } catch { return null; }
}

/**
 * Complete the callback, clearing OAuth response values from the address bar before validation or network I/O.
 * Access tokens exist only in the returned object and the caller's memory.
 */
export async function completePublicAccountSignIn(config: PublicAuthConfig, browser: AuthBrowser): Promise<PublicAccessToken> {
  const callback = new URL(browser.location.href);
  let params: Map<string, string>;
  try {
    params = uniqueParams(callback);
  } catch (error) {
    try { clearResponseUrl(browser, callback); }
    finally { consumePending(browser); }
    throw error;
  }
  // Consume the transaction even if URL replacement fails. Configuration is
  // checked only after callback data has left the address bar.
  let pending: PendingTransaction | null = null;
  try { clearResponseUrl(browser, callback); }
  finally { pending = consumePending(browser); }
  const checked = checkedConfig(config);
  if (!pending) throw new Error('public_account_no_pending_signin');
  const code = params.get('code');
  const state = params.get('state');
  const issuer = params.get('iss');
  if (params.has('error') || params.has('error_description') || params.has('error_uri')) throw new Error('public_account_signin_refused');
  if (!code || !state || !issuer || params.has('response_type')) throw new Error('public_account_incomplete_callback');

  // Remove only protocol response parameters and compare the remaining parsed URI with the registration.
  if (uriWithoutResponseParameters(callback) !== checked.redirectUri || pending.redirectUri !== checked.redirectUri) throw new Error('public_account_redirect_uri_mismatch');
  if (state !== pending.state || pending.clientId !== config.clientId) throw new Error('public_account_state_mismatch');
  if (issuer !== checked.issuer || pending.issuer !== checked.issuer) throw new Error('public_account_issuer_mismatch');
  if (callback.username || callback.password) throw new Error('public_account_redirect_credentials');

  const tokenRequest = browser.tokenRequest ?? globalThis.fetch.bind(globalThis);
  const requestedAt = (browser.now ?? Date.now)();
  const response = await tokenRequest(checked.token.href, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: config.clientId, redirect_uri: checked.redirectUri,
      code, code_verifier: pending.verifier }),
  });
  if (!response.ok) throw new Error('public_account_token_exchange_failed');
  const cacheControl = response.headers.get('cache-control') ?? '';
  if (!cacheControl.split(',').some(value => value.trim().toLowerCase() === 'no-store')) throw new Error('public_account_cacheable_token_response');
  if ((response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new Error('public_account_invalid_token_content_type');
  }
  let body: unknown;
  try { body = await response.json(); } catch { throw new Error('public_account_invalid_token_response'); }
  if (typeof body !== 'object' || body === null) throw new Error('public_account_invalid_token_response');
  const token = body as Record<string, unknown>;
  if (typeof token.access_token !== 'string' || token.access_token.length === 0
    || typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== TOKEN_TYPE.toLowerCase()
    || typeof token.expires_in !== 'number' || !Number.isFinite(token.expires_in) || token.expires_in <= 0
    || token.expires_in > MAX_TOKEN_LIFETIME_SECONDS) {
    throw new Error('public_account_invalid_token_response');
  }
  const expiresAt = requestedAt + token.expires_in * 1000;
  if (expiresAt <= (browser.now ?? Date.now)()) throw new Error('public_account_token_expired');
  return { accessToken: token.access_token, tokenType: TOKEN_TYPE, expiresAt };
}
