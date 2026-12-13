// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createPublicAccountBearerFetch} from '../static/public-account-bearer.ts';

const issuer = 'https://identity.example.test';
const token = {accessToken: 'memory-only-token', expiresAt: 20_000};

test('bearer transport scopes requests to fixed account routes without cookies', async () => {
  const calls: Request[] = [];
  const request = createPublicAccountBearerFetch(issuer, () => token, async (input, init) => {
    calls.push(new Request(String(input), init));
    return Response.json({ok: true});
  }, () => 10_000);
  await request('/discovery', {method: 'POST', body: null});
  await request('/coordination/v1/runner-pin', {method: 'POST', body: JSON.stringify({runner_id: 'r', registration_id: 'g'})});
  await request('/coordination/v1/select', {method: 'POST', body: JSON.stringify({registration_id: 'g', runner_id: 'r', browser_sha256: 'AA'})});
  await request('/coordination/v1/receive', {method: 'POST', body: JSON.stringify({id: 's', after: -1})});
  await request('/coordination/v1/submit', {method: 'POST', body: JSON.stringify({id: 's', sequence: 0, message: {}})});
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/discovery', '/coordination/v1/runner-pin', '/coordination/v1/select',
    '/coordination/v1/receive', '/coordination/v1/submit',
  ]);
  for (const actual of calls) {
    assert.equal(actual.method, 'POST');
    assert.equal(actual.credentials, 'omit');
    assert.equal(actual.mode, 'cors');
    assert.equal(actual.cache, 'no-store');
    assert.equal(actual.redirect, 'error');
    assert.equal(actual.headers.get('authorization'), `Bearer ${token.accessToken}`);
    assert.equal(actual.headers.has('cookie'), false);
    assert.equal(actual.headers.has('x-id-csrf'), false);
  }
  assert.equal(calls[0]?.headers.has('content-type'), false, 'Fetch must not synthesize text/plain for discovery');
  assert.equal(calls[0]?.body, null, 'discovery has no request body');
  assert.equal(await calls[0]?.clone().text(), '');
});

test('expired or absent tokens fail before the network and writes are never retried', async () => {
  let calls = 0;
  const expired = createPublicAccountBearerFetch(issuer, () => ({...token, expiresAt: 10_000}), async () => {
    calls++; return new Response(null, {status: 503});
  }, () => 10_000);
  await assert.rejects(expired('/discovery', {method: 'POST'}), /token_expired/);
  const live = createPublicAccountBearerFetch(issuer, () => token, async () => {
    calls++; return new Response(null, {status: 503});
  }, () => 10_000);
  const response = await live('/coordination/v1/select', {method: 'POST', body: '{}'});
  assert.equal(response.status, 503);
  assert.equal(calls, 1);
});

test('unknown paths, foreign origins, queries and non-POST requests are refused', async () => {
  let calls = 0;
  const request = createPublicAccountBearerFetch(issuer, () => token, async () => {
    calls++; return new Response();
  }, () => 10_000);
  for (const [input, init] of [
    ['/session/context', {method: 'POST'}],
    ['https://other.example.test/discovery', {method: 'POST'}],
    ['/discovery?next=/coordination/v1/select', {method: 'POST'}],
    ['/discovery', {method: 'GET'}],
  ] as const) await assert.rejects(request(input, init));
  assert.equal(calls, 0);
  assert.throws(() => createPublicAccountBearerFetch('http://identity.example.test', () => token));
  assert.throws(() => createPublicAccountBearerFetch(`${issuer}/tenant`, () => token));
});
