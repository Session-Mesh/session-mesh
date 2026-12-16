// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { describe, test } from 'node:test';
import { beginPublicAccountSignIn, completePublicAccountSignIn, PUBLIC_ACCOUNT_AUTH_ENABLED, type AuthBrowser,
  type PublicAuthConfig } from '../static/public-account-auth.ts';

const config: PublicAuthConfig = { enabled: true, issuer: 'https://identity.example', clientId: 'public-site',
  redirectUri: 'https://public.example/auth/callback' };
const KEY = 'mesh.public-account-auth.pending.v1';

function fixture(fetchReply?: (url: string, init: RequestInit) => Promise<Response>) {
  const values = new Map<string, string>();
  const calls: { url: string; init: RequestInit }[] = [];
  const history: string[] = [];
  let href = config.redirectUri;
  let assigned = '';
  const browser: AuthBrowser = {
    location: { get href() { return href; }, assign(url) { assigned = url; } },
    history: { replaceState(_data, _unused, url) { history.push(String(url)); } },
    transactionStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
      removeItem: key => { values.delete(key); } },
    crypto: webcrypto as unknown as AuthBrowser['crypto'],
    tokenRequest: async (url, init) => {
      calls.push({ url, init });
      return fetchReply ? fetchReply(url, init) : new Response(JSON.stringify({ access_token: 'memory-only-token', token_type: 'Bearer', expires_in: 300 }),
        { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    },
    now: () => 1_000,
  };
  const pending = () => JSON.parse(values.get(KEY) ?? 'null') as { state: string; verifier: string } | null;
  const callback = (params: string, uri = config.redirectUri) => { href = `${uri}#${params}`; };
  const setHref = (url: string) => { href = url; };
  return { browser, values, calls, history, pending, callback, setHref, get assigned() { return assigned; } };
}

async function startedFixture() {
  const f = fixture();
  await beginPublicAccountSignIn(config, f.browser);
  return f;
}

describe('public account sign-in stays gated', () => {
  test('the integration switch defaults off and a disabled configuration makes no request or redirect', async () => {
    const f = fixture();
    assert.equal(PUBLIC_ACCOUNT_AUTH_ENABLED, false);
    await assert.rejects(beginPublicAccountSignIn({ ...config, enabled: false }, f.browser), /auth_disabled/);
    assert.equal(f.assigned, '');
    assert.equal(f.values.size, 0);
    assert.equal(f.calls.length, 0);
  });

  test('authorize uses HTTPS, the registered URI, state and an S256 challenge', async () => {
    const f = await startedFixture();
    const authorize = new URL(f.assigned);
    const pending = f.pending();
    assert.equal(authorize.origin, config.issuer);
    assert.equal(authorize.pathname, '/app-auth/authorize');
    assert.equal(authorize.searchParams.get('client_id'), config.clientId);
    assert.equal(authorize.searchParams.get('redirect_uri'), config.redirectUri);
    assert.equal(authorize.searchParams.get('response_type'), 'code');
    assert.equal(authorize.searchParams.get('response_mode'), 'fragment');
    assert.equal(authorize.searchParams.get('state'), pending?.state);
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    const digest = new Uint8Array(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(pending?.verifier ?? '')));
    const challenge = Buffer.from(digest).toString('base64url');
    assert.equal(authorize.searchParams.get('code_challenge'), challenge);
    assert.equal(f.browser.transactionStorage.getItem('access_token'), null);
  });
});

describe('callback and token exchange', () => {
  test('valid callback is cleaned first, consumes state once and exchanges without credentials or caching', async () => {
    const f = await startedFixture();
    const pending = f.pending()!;
    f.callback(`code=abc&state=${pending.state}&iss=${encodeURIComponent(config.issuer)}`);
    const token = await completePublicAccountSignIn(config, f.browser);
    assert.deepEqual(token, { accessToken: 'memory-only-token', tokenType: 'Bearer', expiresAt: 301_000 });
    assert.equal(f.history[0], '/auth/callback');
    assert.equal(f.pending(), null);
    assert.equal(f.values.size, 0, 'neither the code nor the token is persisted');
    assert.equal(f.calls.length, 1);
    const request = f.calls[0]!;
    assert.equal(request.url, `${config.issuer}/app-auth/token`);
    assert.equal(request.init.method, 'POST');
    assert.equal(request.init.credentials, 'omit');
    assert.equal(request.init.cache, 'no-store');
    assert.equal(request.init.redirect, 'error');
    assert.deepEqual(request.init.headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(JSON.parse(String(request.init.body)), { client_id: config.clientId, redirect_uri: config.redirectUri,
      code: 'abc', code_verifier: pending.verifier });
    await assert.rejects(completePublicAccountSignIn(config, f.browser), /no_pending_signin/);
    assert.equal(f.calls.length, 1, 'a replay cannot exchange another code');
  });

  test('state, issuer and exact redirect URI mismatches are refused before exchange', async t => {
    for (const [label, params, uri] of [
      ['state', 'code=abc&state=wrong&iss=https%3A%2F%2Fidentity.example', config.redirectUri],
      ['issuer', 'code=abc&state=PENDING&iss=https%3A%2F%2Fattacker.example', config.redirectUri],
      ['redirect', 'code=abc&state=PENDING&iss=https%3A%2F%2Fidentity.example', 'https://other.example/auth/callback'],
    ] as const) {
      await t.test(label, async () => {
        const f = await startedFixture();
        const state = f.pending()!.state;
        f.callback(params.replace('PENDING', state), uri);
        await assert.rejects(completePublicAccountSignIn(config, f.browser));
        assert.equal(f.calls.length, 0);
        assert.equal(f.pending(), null);
      });
    }
  });

  test('callback URLs containing username or password are rejected even when origin and path match', async () => {
    const f = await startedFixture();
    const state = f.pending()!.state;
    f.callback(`code=abc&state=${state}&iss=${encodeURIComponent(config.issuer)}`,
      'https://attacker@public.example/auth/callback');
    await assert.rejects(completePublicAccountSignIn(config, f.browser), /redirect_credentials/);
    assert.equal(f.history[0], '/auth/callback', 'OAuth response values are removed from the address bar');
    assert.equal(f.calls.length, 0);
  });

  test('duplicate parameters and OAuth errors clear response data and do not exchange', async () => {
    const duplicate = await startedFixture();
    duplicate.callback('code=one&code=two&state=x&iss=https%3A%2F%2Fidentity.example');
    await assert.rejects(completePublicAccountSignIn(config, duplicate.browser), /ambiguous_callback/);
    assert.equal(duplicate.history.length, 1);
    assert.equal(duplicate.history[0], '/auth/callback');
    assert.equal(duplicate.calls.length, 0);
    assert.equal(duplicate.pending(), null);

    const refused = await startedFixture();
    const state = refused.pending()!.state;
    refused.callback(`error=access_denied&state=${state}&iss=${encodeURIComponent(config.issuer)}`);
    await assert.rejects(completePublicAccountSignIn(config, refused.browser), /signin_refused/);
    assert.equal(refused.history[0], '/auth/callback');
    assert.equal(refused.calls.length, 0);
  });

  test('invalid callback configuration still clears response data and consumes the transaction', async () => {
    for (const invalid of [
      {...config, issuer: 'http://identity.example'},
      {...config, redirectUri: 'http://public.example/auth/callback'},
      {...config, enabled: false},
    ]) {
      const f = await startedFixture();
      f.callback(`code=secret&state=${f.pending()!.state}&iss=${encodeURIComponent(config.issuer)}`);
      await assert.rejects(completePublicAccountSignIn(invalid, f.browser));
      assert.deepEqual(f.history, ['/auth/callback']);
      assert.equal(f.pending(), null);
      assert.equal(f.calls.length, 0);
    }
  });

  test('query responses, mixed responses and malformed fragments never exchange a code', async t => {
    for (const [label, makeUrl, clean] of [
      ['query only', (state: string) => `${config.redirectUri}?code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}`,
        '/auth/callback'],
      ['mixed', (state: string) => `${config.redirectUri}?code=leaked#code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}`,
        '/auth/callback'],
      ['bare query marker', (state: string) => `${config.redirectUri}?#code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}`,
        '/auth/callback'],
      ['malformed percent escape', (state: string) => `${config.redirectUri}#code=%GG&state=${state}&iss=${encodeURIComponent(config.issuer)}`,
        '/auth/callback'],
      ['malformed UTF-8 escape', (state: string) => `${config.redirectUri}#code=%FF&state=${state}&iss=${encodeURIComponent(config.issuer)}`,
        '/auth/callback'],
      ['trailing separator', (state: string) => `${config.redirectUri}#code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}&`,
        '/auth/callback'],
      ['empty field', (state: string) => `${config.redirectUri}#code=x&&state=${state}&iss=${encodeURIComponent(config.issuer)}`,
        '/auth/callback'],
      ['unexpected field', (state: string) => `${config.redirectUri}#code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}&extra=1`,
        '/auth/callback'],
      ['incomplete fragment', (state: string) => `${config.redirectUri}#state=${state}&iss=${encodeURIComponent(config.issuer)}`,
        '/auth/callback'],
    ] as const) {
      await t.test(label, async () => {
        const f = await startedFixture();
        f.setHref(makeUrl(f.pending()!.state));
        await assert.rejects(completePublicAccountSignIn(config, f.browser));
        assert.deepEqual(f.history, [clean], 'the address bar is cleaned before any request');
        assert.equal(f.pending(), null);
        assert.equal(f.calls.length, 0);
      });
    }
  });

  test('rejects callback URIs with query or fragment and refuses an unexpected callback query', async () => {
    for (const suffix of ['?next=%2Fwelcome', '?', '#section']) {
      const f = fixture();
      await assert.rejects(beginPublicAccountSignIn({...config, redirectUri: config.redirectUri + suffix}, f.browser),
        /invalid_redirect_uri/);
      assert.equal(f.assigned, '');
      assert.equal(f.values.size, 0);
    }
    const extra = await startedFixture();
    const extraState = extra.pending()!.state;
    extra.callback(`code=x&state=${extraState}&iss=${encodeURIComponent(config.issuer)}`, `${config.redirectUri}?unexpected=1`);
    await assert.rejects(completePublicAccountSignIn(config, extra.browser), /redirect_uri_mismatch/);
    assert.deepEqual(extra.history, ['/auth/callback']);
    assert.equal(extra.calls.length, 0);
  });

  test('rejects registered callback URI query keys, including duplicates', async () => {
    const duplicateConfig = {...config, redirectUri: 'https://public.example/auth/callback?next=%2Fwelcome&next=%2Fother'};
    const f = fixture();
    await assert.rejects(beginPublicAccountSignIn(duplicateConfig, f.browser), /invalid_redirect_uri/);
    assert.equal(f.assigned, '');
    assert.equal(f.values.size, 0);
  });

  test('rejects response keys in the registered callback URI before starting sign-in', async () => {
    for (const key of ['code', 'state', 'iss', 'error', 'error_description', 'error_uri', 'response_type']) {
      const f = fixture();
      const invalid = {...config, redirectUri: `${config.redirectUri}?${key}=registered`};
      await assert.rejects(beginPublicAccountSignIn(invalid, f.browser), /invalid_redirect_uri/);
      assert.equal(f.assigned, '');
      assert.equal(f.values.size, 0);
    }
  });

  test('token endpoint response must be successful, Bearer and no-store', async t => {
    for (const [label, status, body, cacheControl] of [
      ['HTTP failure', 401, {}, 'no-store'], ['cacheable', 200, { access_token: 'x', token_type: 'Bearer', expires_in: 2 }, 'private'],
      ['wrong token type', 200, { access_token: 'x', token_type: 'MAC', expires_in: 2 }, 'no-store'],
      ['invalid expiry', 200, { access_token: 'x', token_type: 'Bearer', expires_in: 0 }, 'no-store'],
      ['oversized expiry', 200, { access_token: 'x', token_type: 'Bearer', expires_in: 86_401 }, 'no-store'],
    ] as const) {
      await t.test(label, async () => {
        const f = fixture(async () => new Response(JSON.stringify(body), { status,
          headers: { 'content-type': 'application/json', 'cache-control': cacheControl } }));
        await beginPublicAccountSignIn(config, f.browser);
        const state = f.pending()!.state;
        f.callback(`code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}`);
        await assert.rejects(completePublicAccountSignIn(config, f.browser));
      });
    }

    const wrongContentType = fixture(async () => new Response(JSON.stringify({ access_token: 'x', token_type: 'Bearer', expires_in: 2 }),
      { status: 200, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } }));
    await beginPublicAccountSignIn(config, wrongContentType.browser);
    const state = wrongContentType.pending()!.state;
    wrongContentType.callback(`code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}`);
    await assert.rejects(completePublicAccountSignIn(config, wrongContentType.browser), /invalid_token_content_type/);
  });

  test('token type is case insensitive and expiry starts before the exchange', async () => {
    let clock = 1_000;
    const f = fixture(async () => {
      clock = 4_000;
      return new Response(JSON.stringify({ access_token: 'x', token_type: 'bearer', expires_in: 2 }),
        { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    });
    const lateBrowser: AuthBrowser = {...f.browser, now: () => clock};
    await beginPublicAccountSignIn(config, f.browser);
    const state = f.pending()!.state;
    f.callback(`code=x&state=${state}&iss=${encodeURIComponent(config.issuer)}`);
    await assert.rejects(completePublicAccountSignIn(config, lateBrowser), /token_expired/);
    assert.equal(f.pending(), null);

    clock = 1_000;
    const valid = fixture(async () => new Response(JSON.stringify({ access_token: 'x', token_type: 'bearer', expires_in: 2 }),
      { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }));
    await beginPublicAccountSignIn(config, valid.browser);
    valid.callback(`code=x&state=${valid.pending()!.state}&iss=${encodeURIComponent(config.issuer)}`);
    assert.deepEqual(await completePublicAccountSignIn(config, valid.browser),
      { accessToken: 'x', tokenType: 'Bearer', expiresAt: 3_000 });
  });

  test('non-HTTPS issuers and redirect URIs are rejected', async () => {
    const f = fixture();
    await assert.rejects(beginPublicAccountSignIn({ ...config, issuer: 'http://identity.example' }, f.browser), /insecure_url/);
    await assert.rejects(beginPublicAccountSignIn({ ...config, redirectUri: 'http://public.example/callback' }, f.browser), /insecure_url/);
    assert.equal(f.assigned, '');
  });
});

test('failed sign-in preserves the original scan for retry without restoring PKCE state', async () => {
  const f = fixture();
  const scan = {fragment: '#mesh-pair-v1=demo', scanned: 42};
  const restored: unknown[] = [];
  const browser = {...f.browser, scan, restoreScan: (item: unknown) => { restored.push(item); }};
  await assert.rejects(beginPublicAccountSignIn({...config, issuer: 'invalid'}, browser));
  assert.deepEqual(restored, [scan]);
  await beginPublicAccountSignIn(config, browser);
  f.setHref(config.redirectUri + '#error=access_denied');
  await assert.rejects(completePublicAccountSignIn(config, browser));
  assert.equal(f.values.has(KEY), false);
  assert.deepEqual(restored, [scan, scan]);
});
