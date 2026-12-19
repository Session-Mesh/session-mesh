// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {encodeApprovalInput, encodeSignedEnvelope} from '../static/local-pairing-v1.ts';
import {approvalDigest, parseRenewal} from '../static/browser-renewal-v1.ts';
import {parseSignalMessage} from '../static/runner-signaling-v1.ts';

import {renewalAttempt} from '../backend/readonly-runner/renewal-attempt.ts';
import type {LocalPairingProvider} from '../backend/readonly-runner/local-pairing-provider.ts';

const binding = {id: 'A'.repeat(43), approval_sha256: Buffer.alloc(32, 1).toString('base64url')};
const req = {kind: 'browser_renewal_request_v1', ...binding} as const;
const reply = {kind: 'browser_renewal_challenge_v1', ...binding,
  pairing_challenge: Buffer.alloc(32, 2).toString('base64url')} as const;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

test('renewal messages are separate from v1 signaling and bound to direction and selection', () => {
  for (const msg of [req, reply]) {
    assert.deepEqual(parseRenewal(encode(msg), msg.kind, binding), msg);
    assert.throws(() => parseSignalMessage(msg));
    assert.throws(() => parseRenewal(encode(msg), msg === req ? reply.kind : req.kind, binding));
    for (const wrong of [{id: 'B'.repeat(43)}, {approval_sha256: 'A'.repeat(43)}])
      assert.throws(() => parseRenewal(encode(msg), msg.kind, {...binding, ...wrong}));
  }
});

test('rejects duplicate keys, noncanonical challenges, oversized and malformed inputs', () => {
  for (const bytes of [Buffer.from('{"id":"' + binding.id + '",' + JSON.stringify(reply).slice(1)),
    encode({...reply, extra: true}), encode({...reply, pairing_challenge: 'A'.repeat(42) + 'B'}),
    Buffer.concat([encode(reply), Buffer.alloc(512, 32)]), Buffer.from([255]), encode(req)])
    assert.throws(() => parseRenewal(bytes, reply.kind, binding), /invalid_browser_renewal/);
});

test('approval digest uses the canonical envelope irrespective of JSON formatting', async () => {
  const input = encodeApprovalInput({runnerPublicKey: Buffer.alloc(32, 1), account: 'account',
    registration: 'reg', runner: 'runner', browserFingerprint: Buffer.alloc(32, 2),
    pairingChallenge: Buffer.alloc(32, 3), issued: 100, expiry: 200});
  const envelope = encodeSignedEnvelope('pairing_approval_v1', input, Buffer.alloc(64, 4));
  const {kind, signature, input: body} = JSON.parse(envelope);
  assert.equal(await approvalDigest(JSON.stringify({signature, input: body, kind}, null, 2)),
    createHash('sha256').update(envelope).digest('base64url'));
  assert.notEqual(await approvalDigest(envelope),
    await approvalDigest(encodeSignedEnvelope('pairing_approval_v1', input, Buffer.alloc(64, 5))));
});

function attempt(deadlineMs = 100_000) {
  let now = 100;
  const controller = new AbortController();
  const provider = {matchesExpiredApproval: async (registration, runner, digest, pin) =>
    registration === 'reg' && runner === 'runner' && digest === binding.approval_sha256 &&
    (!pin || pin.every(byte => byte === 1))} as LocalPairingProvider;
  const flow = renewalAttempt(provider, {id: binding.id, registration: 'reg', runner: 'runner',
    signal: controller.signal, deadlineMs}, () => now);
  const begin = () => flow.begin(encode(req));
  return {begin, controller, flow, at: (value: number) => { now = value; }};
}

test('one negotiated exchange permits only one local confirmation', async () => {
  const a = attempt();
  const [answer, duplicate] = await Promise.all([a.begin(), a.begin()]);
  assert.ok(answer);
  assert.equal(duplicate, null);
  const decoded = parseRenewal(encode(answer), reply.kind, binding);
  assert.deepEqual(decoded, answer);
  const take = () => a.flow.takeForConfirmation(binding.id, answer.pairing_challenge, Buffer.alloc(32, 1));
  const [prompt, second] = await Promise.all([take(), take()]);
  assert.ok(prompt);
  assert.equal(second, null);
  a.at(60_099);
  assert.equal(await prompt.confirm(async () => true), true);
  assert.equal(await prompt.confirm(async () => true), false);
});

test('wrong fingerprint, challenge or selection consumes the pending prompt', async () => {
  for (const change of ['pin', 'challenge', 'id']) {
    const a = attempt();
    const answer = await a.begin();
    assert.ok(answer);
    assert.equal(await a.flow.takeForConfirmation(change === 'id' ? 'other' : binding.id,
      change === 'challenge' ? 'other' : answer.pairing_challenge, Buffer.alloc(32, change === 'pin' ? 2 : 1)), null);
    assert.equal(await a.flow.takeForConfirmation(binding.id, answer.pairing_challenge, Buffer.alloc(32, 1)), null);
  }
});

test('attempt deadline, 60s cutoff, clock regression, denial and closure stay final during consent', async () => {
  for (const reason of ['deadline', 'cutoff', 'regression', 'denied', 'closed']) {
    const a = attempt(reason === 'deadline' ? 200 : 100_000);
    const answer = await a.begin();
    assert.ok(answer);
    const prompt = await a.flow.takeForConfirmation(binding.id, answer.pairing_challenge, Buffer.alloc(32, 1));
    assert.ok(prompt);
    if (reason === 'closed') a.controller.abort();
    if (reason === 'deadline') a.at(200);
    if (reason === 'cutoff') a.at(60_100);
    if (reason === 'regression') a.at(99);
    assert.equal(await prompt.confirm(async () => reason !== 'denied'), false);
    assert.equal(await prompt.confirm(async () => true), false);
    assert.equal(await a.begin(), null);
  }
});

test('browser submits once and rechecks its signed association after the challenge', async () => {
  const {exchangeRenewal} = await import('../static/browser-renewal-exchange.ts');
  for (const mode of ['legacy', 'absent', 'uncertain', 'closed', 'changed', 'wrong', 'ok']) {
    const controller = new AbortController();
    let submits = 0, receives = 0;
    const channel = {
      id: binding.id, signal: controller.signal, negotiated: mode !== 'legacy',
      async submit(bytes: Uint8Array) {
        submits++;
        assert.deepEqual(parseRenewal(bytes, req.kind, binding), req);
        if (mode === 'uncertain') throw new Error('lost receipt');
      },
      async receive() {
        receives++;
        if (mode === 'closed') controller.abort();
        return encode(mode === 'wrong' ? {...reply, id: 'B'.repeat(43)} : reply);
      },
    };
    const store = {async renewalDigest() {
      if (mode === 'absent') return null;
      return mode === 'changed' && receives ? 'A'.repeat(43) : binding.approval_sha256;
    }};
    const [result, duplicate] = await Promise.all([exchangeRenewal(channel, store), exchangeRenewal(channel, store)]);
    assert.equal(result, mode === 'ok' ? reply.pairing_challenge : null);
    assert.equal(duplicate, null);
    assert.equal(await exchangeRenewal(channel, store), null);
    assert.equal(submits, ['legacy', 'absent'].includes(mode) ? 0 : 1);
    assert.equal(receives, mode === 'uncertain' ? 0 : submits);
  }
});

test('closing a selection releases a stalled exchange without waiting for the transport', {timeout: 2000}, async () => {
  const {exchangeRenewal} = await import('../static/browser-renewal-exchange.ts');
  for (const stage of ['read', 'submit', 'receive', 'recheck']) {
    const controller = new AbortController();
    let entered!: () => void, resume!: () => void;
    const stalled = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let reads = 0, submits = 0, receives = 0;
    async function pause(at: string) {
      if (stage === at) { entered(); await gate; }
    }
    const channel = {
      id: binding.id, signal: controller.signal, negotiated: true,
      async submit() { submits++; await pause('submit'); },
      async receive() { receives++; await pause('receive'); return encode(reply); },
    };
    const store = {async renewalDigest() {
      await pause(++reads === 1 ? 'read' : 'recheck');
      return binding.approval_sha256;
    }};
    const result = exchangeRenewal(channel, store);
    await stalled;
    controller.abort();
    assert.equal(await result, null);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await exchangeRenewal(channel, store), null);
    assert.equal(submits, stage === 'read' ? 0 : 1);
    assert.equal(receives, ['read', 'submit'].includes(stage) ? 0 : 1);
    assert.equal(reads, stage === 'recheck' ? 2 : 1);
  }
});

test('only an admitted renewal polls on 204 and never repeats submit', {timeout: 3000}, async () => {
  const {exchangeRenewal} = await import('../static/browser-renewal-exchange.ts');
  for (const mode of ['unadmitted', 'pending', 'aborted', 'failed', 'empty']) {
    const controller = new AbortController();
    let submits = 0, polls = 0;
    const channel = {
      id: binding.id, signal: controller.signal, negotiated: mode !== 'unadmitted',
      async submit() { submits++; },
      async receive() {
        polls++;
        if (mode === 'failed') throw new Error('transport');
        if (mode === 'empty') return new Uint8Array();
        if (mode === 'aborted') controller.abort();
        return polls === 1 ? null : encode(reply);
      },
    };
    const result = await exchangeRenewal(channel, {async renewalDigest() { return binding.approval_sha256; }});
    assert.equal(result, mode === 'pending' ? reply.pairing_challenge : null);
    assert.equal(submits, mode === 'unadmitted' ? 0 : 1);
    assert.equal(polls, mode === 'pending' ? 2 : submits);
  }
});

test('lab clients use only the admitted selection and the dedicated no-store routes', async () => {
  const {labChannel} = await import('../static/renewal-lab-channel.ts');
  const controller = new AbortController();
  const admission = {id: binding.id, admitted: true, signal: controller.signal, side: 'browser' as const};
  const headers = {'cache-control': 'no-store'};
  const calls: string[] = [];
  const post = async (path: string, body: string) => {
    calls.push(path);
    if (path.endsWith('/submit')) {
      assert.deepEqual(JSON.parse(body), req);
      return Response.json({status: 'accepted'}, {headers});
    }
    assert.deepEqual(JSON.parse(body), {id: binding.id});
    return calls.length === 2 ? new Response(null, {status: 204, headers}) : Response.json(reply, {headers});
  };
  assert.throws(() => labChannel({...admission, admitted: false}, post));
  await assert.rejects(labChannel({...admission, side: 'runner'}, post).submit(encode(req)));
  await assert.rejects(labChannel(admission, post).submit(encode({...req, id: 'B'.repeat(43)})));
  assert.equal(calls.length, 0);
  const channel = labChannel(admission, post);
  await channel.submit(encode(req));
  await assert.rejects(channel.submit(encode(req)));
  assert.equal(await channel.receive(), null);
  assert.deepEqual(parseRenewal((await channel.receive())!, reply.kind, binding), reply);
  controller.abort();
  await assert.rejects(channel.receive());
  assert.deepEqual(calls, ['submit', 'receive', 'receive'].map(op => '/coordination-lab/v1/browser-renewal/' + op));
});

test('the lab channel rejects ambiguous receipts and non-pending empty responses', async () => {
  const {labChannel} = await import('../static/renewal-lab-channel.ts');
  const admission = {id: binding.id, admitted: true, signal: new AbortController().signal, side: 'runner' as const};
  const headers = {'cache-control': 'no-store'};
  for (const response of [new Response(null, {status: 204}), new Response(null, {headers}),
    new Response('x'.repeat(513), {headers}), new Response(null, {status: 403, headers})]) {
    await assert.rejects(labChannel(admission, async () => response).receive());
  }
  let calls = 0;
  const channel = labChannel(admission, async () => {
    calls++;
    return Response.json({status: 'accepted', extra: true}, {headers});
  });
  await assert.rejects(channel.submit(encode(reply)));
  await assert.rejects(channel.submit(encode(reply)));
  assert.equal(calls, 1);
});

test('network 204 may expose an empty stream but never payload bytes', async () => {
  const {labChannel} = await import('../static/renewal-lab-channel.ts');
  for (const payload of ['', 'x']) {
    const channel = labChannel({id: binding.id, admitted: true, signal: new AbortController().signal,
      side: 'browser'}, async () => {
      const response = new Response(payload, {headers: {'cache-control': 'no-store'}});
      Object.defineProperty(response, 'status', {value: 204});
      return response;
    });
    if (payload) await assert.rejects(channel.receive());
    else assert.equal(await channel.receive(), null);
  }
});

test('the renewal HTTP deadline does not expire the established terminal', async t => {
  const {labChannel} = await import('../static/renewal-lab-channel.ts');
  const owner = new AbortController();
  const exchange = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60_000);
    return exchange.signal;
  });
  let calls = 0;
  const channel = labChannel({id: binding.id, admitted: true, signal: owner.signal, side: 'browser'},
    async () => {
      calls++;
      return Response.json(reply, {headers: {'cache-control': 'no-store'}});
    });
  assert.deepEqual(parseRenewal((await channel.receive())!, reply.kind, binding), reply);
  exchange.abort();
  await assert.rejects(channel.receive());
  assert.equal(calls, 1);
  assert.equal(channel.signal.aborted, false, 'the terminal is still owned by the caller');
  owner.abort();
  assert.equal(channel.signal.aborted, true);
});

test('both authenticated roles must observe agreement before exchanging renewal messages', async () => {
  const {negotiateLabChannel} = await import('../static/renewal-lab-channel.ts');
  const headers = {'cache-control': 'no-store'};
  const admission = {id: binding.id, admitted: true, signal: new AbortController().signal};
  const roles = new Set<string>();
  const declare = (side: 'browser' | 'runner') => negotiateLabChannel({...admission, side}, async (path, body) => {
    assert.equal(path, '/coordination-lab/v1/browser-renewal/capability');
    assert.deepEqual(JSON.parse(body), {id: binding.id, capability: 'browser_approval_renewal_v1'});
    roles.add(side);
    return roles.size === 1 ? new Response(null, {status: 202, headers}) : new Response(body, {headers});
  });
  const result = await Promise.all([declare('browser'), declare('runner')]);
  assert.ok(result.every(c => c.negotiated && c.signal === admission.signal));
  for (const response of [
    new Response(null, {status: 204, headers}),
    Response.json({id: 'B'.repeat(43), capability: 'browser_approval_renewal_v1'}, {headers}),
    Response.json({id: binding.id, capability: 'other'}, {headers}),
    Response.json({id: binding.id, capability: 'browser_approval_renewal_v1',control:true}, {headers}),
    Response.json({id: binding.id, capability: 'browser_approval_renewal_v1'}),
  ]) {
    let calls = 0;
    await assert.rejects(negotiateLabChannel({...admission, side: 'runner'}, async () => {
      calls++;
      return response;
    }));
    assert.equal(calls, 1);
  }
});

test('the runner checks the wire digest against local state before issuing a challenge', async () => {
  for (const payload of [{...req, approval_sha256: 'D'.repeat(42) + 'A'},
    {...req, id: 'B'.repeat(43)}, {...req, extra: true}]) {
    const {flow, begin} = attempt();
    assert.equal(await flow.begin(encode(payload)), null);
    assert.equal(await begin(), null);
  }
});

test('runner polls only pending receipts and exposes confirmation only after accepted submit', async () => {
  const {runnerLabExchange} = await import('../backend/readonly-runner/renewal-lab-exchange.ts');
  for (const mode of ['ok', 'uncertain', 'cancel', 'absent', 'expired']) {
    const abort = new AbortController();
    const flow = attempt().flow;
    const provider = {negotiatedRenewal: () => ({begin: flow.begin, confirmAnswer: async () => null})};
    const seen: string[] = [];
    const headers = {'cache-control': 'no-store'};
    const start = runnerLabExchange(provider, {id: binding.id, registration: 'reg', runner: 'runner',
      admitted: mode !== 'absent', deadlineMs: mode === 'expired' ? 0 : performance.now() + 5000,
      signal: abort.signal}, async (path, body) => {
        const op = path.split('/').pop()!;
        seen.push(op);
        if (op === 'capability') return new Response(body, {headers});
        if (op === 'receive') {
          if (mode === 'cancel') abort.abort();
          return seen.length === 2 ? new Response(null, {status: 204, headers}) : Response.json(req, {headers});
        }
        if (mode === 'uncertain') throw Error('lost receipt');
        return Response.json({status: 'accepted'}, {headers});
      });
    const [result, duplicate] = await Promise.all([start(), start()]);
    assert.equal(duplicate, null);
    assert.equal(await start(), null);
    assert.equal(!!result, mode === 'ok');
    assert.deepEqual(seen, ['absent', 'expired'].includes(mode) ? [] : mode === 'cancel'
      ? ['capability', 'receive'] : ['capability', 'receive', 'receive', 'submit']);
  }
});

test('renewal route adapter stays off by default and binds all calls to the selected issuer', async () => {
  const {renewalTransport} = await import('../static/renewal-route-transport.ts');
  const issuer = 'https://identity.example.test';
  const calls: Request[] = [];
  let reads = 0;
  let expiresAt = Date.now() + 60_000;
  const read = () => ({accessToken: 'synthetic-' + ++reads, expiresAt});
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    return new Response(null, {status: 204});
  };
  assert.equal(renewalTransport(issuer, read, {fetcher}), null);
  const options = {enabled: true, fetcher};
  for (const bad of [issuer + '/', issuer + '/other', 'http://identity.example.test', issuer + '?x']) {
    assert.throws(() => renewalTransport(bad, read, options));
  }
  const post = renewalTransport(issuer, read, options)!;
  const signal = new AbortController().signal;
  const base = '/coordination-lab/v1/browser-renewal/' as const;
  const receive = (base + 'receive') as Parameters<typeof post>[0];
  for (const bad of [receive + '/', receive + '?x', '/coordination/v1/select', issuer + receive]) {
    await assert.rejects(post(bad as typeof receive, '{}', signal));
  }
  await assert.rejects(post(receive, 'é'.repeat(257), signal));
  await assert.rejects(post(receive, '{}', AbortSignal.abort()));
  assert.equal(reads, 0);
  for (const op of ['capability', 'receive', 'submit'] as const) {
    await post(`${base}${op}`, '{}', signal);
    const call = calls.at(-1)!;
    assert.equal(call.url, issuer + '/coordination/browser-renewal/v1/' + op);
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.get('authorization'), 'Bearer synthetic-' + calls.length);
    assert.equal(call.headers.has('x-id-csrf'), false);
    assert.equal(call.credentials, 'omit');
    assert.equal(call.redirect, 'error');
    assert.equal(call.cache, 'no-store');
  }
  expiresAt = 0;
  await assert.rejects(post(receive, '{}', signal));
  assert.equal(calls.length, 3);
});

test('both adapters exchange one challenge on the opt-in routes with separate role credentials', async () => {
  const {renewalTransport} = await import('../static/renewal-route-transport.ts');
  const {runnerLabExchange} = await import('../backend/readonly-runner/renewal-lab-exchange.ts');
  const {negotiateLabChannel} = await import('../static/renewal-lab-channel.ts');
  const {exchangeRenewal} = await import('../static/browser-renewal-exchange.ts');
  const issuer = 'https://identity.example.test';
  const signal = AbortSignal.timeout(5000);
  const headers = {'cache-control': 'no-store'};
  const roles = new Set<string>();
  const messages = new Map<string, string>();
  const submits: string[] = [];
  const adapter = (role: 'browser' | 'runner') => renewalTransport(issuer,
    () => ({accessToken: 'fixture-' + role, expiresAt: Date.now() + 5000}), {
      enabled: true,
      async fetcher(input, init) {
        const call = new Request(input, init);
        assert.equal(call.headers.get('authorization'), 'Bearer fixture-' + role);
        assert.equal(call.credentials, 'omit');
        const body = await call.text();
        assert.equal(JSON.parse(body).id, binding.id);
        const root = issuer + '/coordination/browser-renewal/v1/';
        if (call.url === root + 'capability') {
          roles.add(role);
          return roles.size === 2 ? new Response(body, {headers}) : new Response(null, {status: 202, headers});
        }
        assert.equal(roles.size, 2);
        if (call.url === root + 'submit') {
          submits.push(role);
          messages.set(role, body);
          return Response.json({status: 'accepted'}, {headers});
        }
        assert.equal(call.url, root + 'receive');
        const peer = messages.get(role === 'browser' ? 'runner' : 'browser');
        return peer ? new Response(peer, {headers}) : new Response(null, {status: 204, headers});
      },
    })!;
  const selection = {id: binding.id, registration: 'reg', runner: 'runner', admitted: true,
    signal, deadlineMs: performance.now() + 5000};
  const {flow} = attempt();
  const start = runnerLabExchange({negotiatedRenewal: () => ({begin: flow.begin,
    confirmAnswer: async () => null})}, selection, adapter('runner'));
  const [runner, challenge] = await Promise.all([start(), (async () => {
    const channel = await negotiateLabChannel({...selection, side: 'browser'}, adapter('browser'));
    return exchangeRenewal(channel, {renewalDigest: async () => binding.approval_sha256});
  })()]);
  assert.ok(runner && challenge);
  assert.deepEqual(submits, ['browser', 'runner']);
  assert.ok(await flow.takeForConfirmation(binding.id, challenge, Buffer.alloc(32, 1)));
});

test('selection answers retain ordinary pairing only before agreement and bind the accepted challenge once', {timeout: 5000}, async () => {
  const {beginSelectionRenewal} = await import('../backend/readonly-runner/renewal-lab-exchange.ts');
  for (const mode of ['ordinary', 'ok', 'lost', 'wrong', 'missing', 'closed']) {
    const {flow, controller} = attempt();
    const confirmAnswer = async () => null;
    const headers = {'cache-control': 'no-store'};
    let submitted = 0;
    let report!: (challenge: Buffer) => void;
    const sent = new Promise<Buffer>(resolve => { report = resolve; });
    const exchange = beginSelectionRenewal({negotiatedRenewal: () => ({begin: flow.begin, confirmAnswer})},
      {id: binding.id, registration: 'reg', runner: 'runner', deadlineMs: performance.now() + 3000,
        signal: controller.signal}, async (path, body) => {
        if (path.endsWith('/capability')) return new Response(body, {headers});
        if (path.endsWith('/receive')) return Response.json(req, {headers});
        submitted++;
        report(Buffer.from(JSON.parse(body).pairing_challenge, 'base64url'));
        if (mode === 'lost') throw Error('lost receipt');
        return Response.json({status: 'accepted'}, {headers});
      });
    if (mode === 'ordinary') assert.equal(await exchange.answer(), undefined);
    else {
      const challenge = await sent;
      if (mode === 'closed') controller.abort();
      if (mode === 'wrong') {
        assert.equal(challenge.length, 32);
        challenge[0] = challenge[0]! ^ 1;
      }
      if (mode === 'ok') assert.equal(await exchange.answer(challenge), confirmAnswer);
      else await assert.rejects(exchange.answer(mode === 'missing' ? undefined : challenge), /pairing_denied/);
    }
    await assert.rejects(exchange.answer(), /pairing_denied/);
    exchange.close();
    assert.equal(submitted, mode === 'ordinary' ? 0 : 1);
  }
});
