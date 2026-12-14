// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createPublicAccountBearerFetch} from '../static/public-account-bearer.ts';
import {createPublicAccountSelection} from '../static/public-account-selection.ts';

const runner = {registrationId: 'reg-1', runnerId: 'runner-1'};
const token = {accessToken: 'memory-token', expiresAt: 20_000};
const selectionId = 'A'.repeat(43);
const ready = async (actual: typeof runner) => {
  let claimed = false;
  return {runner: actual, state: 'local_record_ready' as const,
    claimSelection: () => { if (claimed) return false; claimed = true; return true; },
    onPending: (_id: string, _signal: AbortSignal) => undefined};
};
const signal = () => new AbortController().signal;

test('pairing v1 selection sends only an exact two-field bearer request', async () => {
  const calls: Request[] = [];
  const pendingIds: string[] = [];
  const attempt = signal();
  const lifetime = new AbortController();
  let linkedSignal: AbortSignal | undefined;
  const fetcher = createPublicAccountBearerFetch('https://identity.example.test', () => token,
    async (input, init) => {
      calls.push(new Request(String(input), init));
      return Response.json({id: selectionId}, {status: 201});
    }, () => 10_000);
  const local = async (actual: typeof runner) => ({...await ready(actual),
    onPending: (id: string, linked: AbortSignal, original: AbortSignal) => {
      pendingIds.push(id);
      linkedSignal = linked;
      assert.equal(original, attempt, 'followState needs the exact panel attempt signal');
      assert.notEqual(linked, original, 'adapter also needs the linked login lifetime');
    }});
  assert.equal(await createPublicAccountSelection(fetcher, local, lifetime.signal)(runner, attempt), 'pending');
  assert.deepEqual(pendingIds, [selectionId]);
  lifetime.abort();
  assert.equal(linkedSignal?.aborted, true);
  assert.equal(attempt.aborted, false);
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ['/coordination/v1/select']);
  assert.deepEqual(await calls[0]!.json(),
    {registration_id: runner.registrationId, runner_id: runner.runnerId});
  assert.equal(calls[0]!.credentials, 'omit');
  assert.equal(calls[0]!.redirect, 'error');
  assert.equal(calls[0]!.headers.get('authorization'), `Bearer ${token.accessToken}`);
  assert.equal(calls[0]!.headers.has('cookie'), false);
  assert.equal(calls[0]!.headers.has('x-id-csrf'), false);
});

test('absent or invalid trusted local context never contacts the issuer', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return Response.json({id: selectionId}, {status: 201}); };
  assert.equal(await createPublicAccountSelection(fetcher)(runner, signal()), 'unpaired');
  assert.equal(await createPublicAccountSelection(fetcher, ready)(
    {registrationId: 'bad\npath', runnerId: 'runner-1'}, signal()), 'unavailable');
  assert.equal(await createPublicAccountSelection(fetcher, async () => ({
    ...await ready(runner), runner: {registrationId: 'other', runnerId: runner.runnerId},
  }))(runner, signal()), 'unpaired');
  assert.equal(await createPublicAccountSelection(fetcher, async () => ({
    ...await ready(runner), state: 'not-ready' as 'local_record_ready',
  }))(runner, signal()), 'unpaired');
  assert.equal(await createPublicAccountSelection(fetcher, async () => ({
    ...await ready(runner), onPending: null as unknown as (id: string) => void,
  }))(runner, signal()), 'unpaired');
  assert.equal(await createPublicAccountSelection(fetcher, async () => ({
    ...await ready(runner), claimSelection: null as unknown as () => boolean,
  }))(runner, signal()), 'unpaired');
  const ended = new AbortController(); ended.abort();
  assert.equal(await createPublicAccountSelection(fetcher, ready, ended.signal)(runner, signal()), 'unavailable');
  assert.equal(calls, 0);
});

test('a cancelled selection cannot reuse its local record or a fresh wrapper around it', async () => {
  const record = await ready(runner);
  let claims = 0;
  const originalClaim = record.claimSelection;
  const claimed = {...record, claimSelection: () => { claims++; return originalClaim(); }};
  let requests = 0;
  let current = claimed;
  const select = createPublicAccountSelection(async () => {
    requests++;
    return Response.json({id: selectionId}, {status: 201});
  }, async () => current);
  const first = new AbortController();
  assert.equal(await select(runner, first.signal), 'pending');
  first.abort();
  assert.equal(await select(runner, signal()), 'unpaired', 'the same record cannot be claimed twice');
  current = {...claimed};
  assert.equal(await select(runner, signal()), 'unpaired', 'a wrapper cannot restore a consumed QR');
  assert.equal(claims, 2);
  assert.equal(requests, 1, 'only the first explicit action sends a selection');
});

test('oversize and malformed selection replies never hand an ID to the local adapter', async () => {
  let cancelled = false;
  const oversize = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(257))); },
    cancel() { cancelled = true; },
  }), {status: 201});
  const invalidUtf8 = new Response(new Uint8Array([0xff]), {status: 201});
  let handedOff = 0;
  for (const response of [oversize, invalidUtf8]) {
    const select = createPublicAccountSelection(async () => response,
      async actual => ({...await ready(actual), onPending: () => { handedOff++; }}));
    assert.equal(await select(runner, signal()), 'unavailable');
  }
  assert.equal(cancelled, true, 'the oversized stream is cancelled at the byte cap');
  assert.equal(handedOff, 0);
});

test('ending a login during local pairing prevents a delayed same-runner selection', async () => {
  let release!: (value: Awaited<ReturnType<typeof ready>>) => void;
  const local = new Promise<Awaited<ReturnType<typeof ready>>>(resolve => { release = resolve; });
  const lifetime = new AbortController();
  let calls = 0;
  const select = createPublicAccountSelection(async () => { calls++; return Response.json({}); },
    async () => local, lifetime.signal);
  const result = select(runner, signal());
  lifetime.abort(); release(await ready(runner));
  await assert.rejects(result, {name: 'AbortError'});
  assert.equal(calls, 0);
});

test('refused and uncertain responses are one-shot and do not claim a connection', async () => {
  for (const [response, expected] of [
    [new Response(null, {status: 403}), 'refused'],
    [new Response(null, {status: 503}), 'unavailable'],
    [Response.json({id: 'invalid'}, {status: 201}), 'unavailable'],
    [Response.json({id: selectionId, extra: true}, {status: 201}), 'unavailable'],
    [Response.json({id: 'a'.repeat(43)}, {status: 201}), 'unavailable'],
  ] as const) {
    let selections = 0;
    const fetcher = async () => { selections++; return response; };
    assert.equal(await createPublicAccountSelection(fetcher, ready)(runner, signal()), expected);
    assert.equal(selections, 1);
  }
});

test('a failed pending-ID handoff never claims a connection or replays selection', async () => {
  let requests = 0;
  let linked: AbortSignal | undefined;
  const fetcher = async () => { requests++; return Response.json({id: selectionId}, {status: 201}); };
  const local = async (actual: typeof runner) => ({...await ready(actual),
    onPending: (_id: string, signal: AbortSignal) => { linked = signal; throw new Error('local_adapter_unavailable'); }});
  assert.equal(await createPublicAccountSelection(fetcher, local)(runner, signal()), 'unavailable');
  assert.equal(requests, 1);
  assert.equal(linked?.aborted, true);
});

test('login expiry during pending-ID handoff leaves selection uncertain without replay', async () => {
  const lifetime = new AbortController();
  let requests = 0;
  const fetcher = async () => { requests++; return Response.json({id: selectionId}, {status: 201}); };
  const local = async (actual: typeof runner) => ({...await ready(actual),
    onPending: () => { lifetime.abort(); }});
  await assert.rejects(createPublicAccountSelection(fetcher, local, lifetime.signal)(runner, signal()),
    {name: 'AbortError'});
  assert.equal(requests, 1);
});
