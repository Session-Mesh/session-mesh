/* SPDX-License-Identifier: AGPL-3.0-or-later; Copyright (c) 2026 Atacama <contact@atacama.tech> */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createRunnerCoordination, type FetchLike } from '../static/runner-coordination-client.ts';

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('runner coordination client', () => {
  test('sends the four contract requests over HTTPS with the bearer in the authorization header', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const replies = [json({ id: 'selection-1' }), json({ status: 'accepted' }), json({ status: 'accepted' }), json([{ sequence: 0, message: { text: 'hello' } }])];
    const fetcher: FetchLike = async (input, init) => {
      calls.push({ url: String(input), init: init! });
      return replies.shift()!;
    };
    const api = createRunnerCoordination('https://coord.example/prefix', 'opaque-bearer', fetcher);

    assert.equal(await api.invite('runner-a', 'registration-a'), 'selection-1');
    assert.equal(await api.accept('selection-1'), null);
    await api.submit('selection-1', 0, { text: 'hello' });
    assert.deepEqual(await api.receive('selection-1', -1), [{ sequence: 0, message: { text: 'hello' } }]);
    assert.deepEqual(calls.map(call => call.url), [
      'https://coord.example/coordination/v1/invite', 'https://coord.example/coordination/v1/accept',
      'https://coord.example/coordination/v1/submit', 'https://coord.example/coordination/v1/receive',
    ]);
    assert.deepEqual(calls.map(call => JSON.parse(String(call.init.body))), [
      { runner_id: 'runner-a', registration_id: 'registration-a' }, { id: 'selection-1' },
      { id: 'selection-1', sequence: 0, message: { text: 'hello' } }, { id: 'selection-1', after: -1 },
    ]);
    for (const { init } of calls) {
      assert.equal(init.method, 'POST');
      assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer opaque-bearer');
      assert.equal(init.redirect, 'error');
    }
  });

  test('accept optionally returns a validated paired browser fingerprint', async () => {
    const fingerprint = Array(32).fill('ab').join(':');
    const api = createRunnerCoordination('https://coord.example', 'bearer', async () =>
      json({ status: 'accepted', browser_sha256: fingerprint }));
    assert.equal(await api.accept('selection'), fingerprint.toUpperCase());

    const malformed = createRunnerCoordination('https://coord.example', 'bearer', async () =>
      json({ status: 'accepted', browser_sha256: 'not-a-pin' }));
    await assert.rejects(malformed.accept('selection'));
    const extra = createRunnerCoordination('https://coord.example', 'bearer', async () =>
      json({ status: 'accepted', browser_sha256: fingerprint, extra: true }));
    await assert.rejects(extra.accept('selection'));
  });

  test('an empty selection is null and arguments are validated before making a request', async () => {
    let calls = 0;
    const api = createRunnerCoordination('https://coord.example', 'bearer', async () => { calls++; return json({ id: null }); });
    assert.equal(await api.invite('r', 'reg'), null);
    await assert.rejects(api.submit('id', -1, 'x'), TypeError);
    await assert.rejects(api.receive('id', -2), TypeError);
    assert.equal(calls, 1);
  });

  test('uses the bounded selection and accepted-attempt deadlines', async () => {
    const timeouts: number[] = [];
    const replies = [json({ id: null }), json({ status: 'accepted' })];
    const originalTimeout = AbortSignal.timeout;
    Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: (ms: number) => { timeouts.push(ms); return originalTimeout(ms); } });
    const api = createRunnerCoordination('https://coord.example', 'bearer', async (_input, init) => {
      assert.ok(init!.signal instanceof AbortSignal);
      return replies.shift()!;
    });
    try {
      await api.invite('r', 'reg');
      await api.accept('id');
      assert.deepEqual(timeouts, [30_000, 120_000]);
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: originalTimeout });
    }
  });

  test('does not retry a mutation after an uncertain network failure', async () => {
    let calls = 0;
    const api = createRunnerCoordination('https://coord.example', 'never-log-this-token', async () => {
      calls++;
      throw new Error('socket closed');
    });
    await assert.rejects(api.submit('id', 0, 'message'), error => {
      assert.equal((error as { outcomeUnknown: boolean }).outcomeUnknown, true);
      assert.equal((error as Error).message.includes('never-log-this-token'), false);
      return true;
    });
    assert.equal(calls, 1);
  });

  test('rejects non-200, malformed, oversized, and extra-field responses', async () => {
    const replies = [
      new Response('not json', { status: 503 }),
      json({ id: 'id', unexpected: true }),
      new Response('x'.repeat(1_048_577), { status: 200 }),
      json([{ sequence: -1, message: 'bad' }]),
    ];
    const api = createRunnerCoordination('https://coord.example', 'bearer', async () => replies.shift()!);
    await assert.rejects(api.invite('r', 'reg'));
    await assert.rejects(api.invite('r', 'reg'));
    await assert.rejects(api.accept('id'));
    await assert.rejects(api.receive('id', -1));
  });

  test('requires a clean HTTPS URL and a bounded bearer', () => {
    assert.throws(() => createRunnerCoordination('http://coord.example', 'bearer'));
    assert.throws(() => createRunnerCoordination('https://user:pass@coord.example', 'bearer'));
    assert.throws(() => createRunnerCoordination('https://coord.example', 'bad\nbearer'));
  });
});
