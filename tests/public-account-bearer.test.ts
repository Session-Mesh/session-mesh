// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createAttachmentAttempt, createPublicAccountBearerFetch, createPublicAccountRenewal} from '../static/public-account-bearer.ts';

const issuer = 'https://identity.example.test';
const token = {accessToken: 'memory-only-token', expiresAt: 20_000};

test('bearer transport scopes requests to fixed account routes without cookies', async () => {
  const calls: Request[] = [];
  const request = createPublicAccountBearerFetch(issuer, () => token, async (input, init) => {
    calls.push(new Request(String(input), init));
    return Response.json({ok: true});
  }, () => 10_000);
  await request('/discovery', {method: 'POST', body: null});
  await request('/coordination/v1/select', {method: 'POST', body: JSON.stringify({registration_id: 'g', runner_id: 'r'})});
  await request('/coordination/v1/pairing-context', {method: 'POST', body: JSON.stringify({registration_id: 'g', runner_id: 'r'})});
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/discovery', '/coordination/v1/select', '/coordination/v1/pairing-context',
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
    ['/coordination/v1/runner-pin', {method: 'POST'}],
    ['/coordination/v1/unknown', {method: 'POST'}],
    ['https://other.example.test/discovery', {method: 'POST'}],
    ['/discovery?next=/coordination/v1/select', {method: 'POST'}],
    ['/discovery', {method: 'GET'}],
  ] as const) await assert.rejects(request(input, init));
  assert.equal(calls, 0);
  assert.throws(() => createPublicAccountBearerFetch('http://identity.example.test', () => token));
  assert.throws(() => createPublicAccountBearerFetch(`${issuer}/tenant`, () => token));
});

test('renewal is opt-in and separate from ordinary account requests', async () => {
  const calls: string[] = [];
  const fetcher = async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(null, {status: 204});
  };
  let live = true;
  const read = () => live ? {...token, expiresAt: Date.now() + 30000} : null;
  const ordinary = createPublicAccountBearerFetch(issuer, read, fetcher);
  const route = '/coordination/browser-renewal/v1/capability';
  await assert.rejects(ordinary(route, {method: 'POST'}), /route_refused/);
  assert.equal(createPublicAccountRenewal(issuer, read, false, fetcher), null);
  const post = createPublicAccountRenewal(issuer, read, true, fetcher);
  assert.ok(post);
  const signal = new AbortController().signal;
  await post('/coordination-lab/v1/browser-renewal/capability', '{}', signal);
  live = false;
  await assert.rejects(post('/coordination-lab/v1/browser-renewal/receive', '{}', signal),
    /credential_unavailable/);
  assert.deepEqual(calls, [issuer + route]);
});

test('attachment receipts accept mixed-case JSON but reject other media types', async () => {
  const {signal} = new AbortController();
  let type = 'Application/JSON; charset=utf-8';
  const api = createAttachmentAttempt(issuer, () => ({...token,expiresAt:Date.now()+10000}), signal,
    async () => Response.json({request_id:'req'}, {headers:{'Cache-Control':'no-store', 'Content-Type':type}}));
  assert.equal(await api.begin(signal), 'req');
  assert.deepEqual(await api.read('req',signal), {request_id:'req'});
  type = 'text/plain';
  await assert.rejects(api.read('req',signal), /attachment_unavailable/);
});

test('lost creation receipt recovers by attempt lookup only, then reads the bound offer', async () => {
  const calls: {path:string; body:string}[] = [];
  const auth = new AbortController();
  const {signal} = new AbortController();
  const offer = {request_id: 'one', issuer, version: 1, challenge: 'A'.repeat(43), expires_at: 4_000_000_000};
  const api = createAttachmentAttempt(issuer, () => ({...token, expiresAt: Date.now()+10000}), auth.signal,
    async (url, init) => {
      calls.push({path:String(url), body:String(init?.body)});
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.referrerPolicy, 'no-referrer');
      assert.equal(init?.redirect, 'error');
      if (calls.length === 1) throw Error('lost');
      return Response.json(calls.length === 2 ? {request_id:'one'} : offer, {headers:{'Cache-Control':'no-store'}});
    });
  await assert.rejects(api.begin(signal), /lost/);
  assert.equal(await api.begin(signal), 'one');
  assert.equal(await api.begin(signal), 'one');
  assert.equal(calls[0]?.body, calls[1]?.body);
  assert.match(calls[0]!.body, /attempt_key/);
  await assert.rejects(api.read('other',signal));
  assert.deepEqual(JSON.parse(await api.offer(signal)), offer);
  assert.deepEqual(calls.map(c=>c.path), ['create','status','offer'].map(op=>issuer+'/runner-attachment/v1/'+op));
  assert.deepEqual(JSON.parse(calls[2]!.body), {request_id:'one'});
  auth.abort();
  await assert.rejects(api.read('one', signal));
  assert.equal(calls.length, 3);
});

test('attachment routes are absent from ordinary account fetch and invalid offers stay local', async () => {
  const read = () => ({...token, expiresAt: Date.now()+10000});
  const ordinary = createPublicAccountBearerFetch(issuer,read,async () => { throw Error('unexpected'); });
  for (const op of ['create','status','offer']) await assert.rejects(
    ordinary('/runner-attachment/v1/'+op,{method:'POST'}), /route_refused/);
  const {signal} = new AbortController();
  for (const bad of [{issuer:'https://other.invalid'}, {request_id:'two'}, {expires_at:1},
    {challenge:'A'.repeat(42)+'B'}, {extra:true}]) {
    const api = createAttachmentAttempt(issuer,read,signal,async url => Response.json(
      String(url).endsWith('/create') ? {request_id:'one'} :
        {request_id:'one', issuer, version:1, challenge:'A'.repeat(43), expires_at:4_000_000_000, ...bad},
      {headers:{'Cache-Control':'no-store'}}));
    await api.begin(signal);
    await assert.rejects(api.offer(signal));
  }
});

test('two clicks send one creation and logout invalidates its late response', async () => {
  const account = new AbortController();
  const {signal} = new AbortController();
  let resolve!: (response: Response) => void;
  let writes = 0;
  const api = createAttachmentAttempt(issuer, () => ({...token, expiresAt: Date.now()+10000}),
    account.signal, async () => {
      writes++;
      return new Promise<Response>(done => { resolve = done; });
    });
  const first = api.begin(signal);
  await assert.rejects(api.begin(signal), /busy/);
  account.abort();
  resolve(Response.json({request_id:'late'}, {status:201, headers:{'Cache-Control':'no-store'}}));
  await assert.rejects(first, {name:'AbortError'});
  await assert.rejects(api.begin(signal), {name:'AbortError'});
  assert.equal(writes, 1);
});

for (const lost of ['relay-proof', 'confirm', 'submit']) {
  test('lost ' + lost + ' is never replayed', async () => {
    const {signal} = new AbortController();
    const calls: string[] = [];
    const api = createAttachmentAttempt(issuer, () => ({...token,expiresAt:Date.now()+10000}), signal,
      async url => {
        const op = String(url).split('/').pop()!;
        calls.push(op);
        if (op === lost) throw Error('lost');
        return Response.json(op === 'proof-status' ? {received:true} :
          {request_id:'req',status:'checking',...(lost === 'confirm' ? {} : {expires_at:4000000000})}, {headers:{'Cache-Control':'no-store'}});
      });
    await api.begin(signal);
    const proof = JSON.stringify({request_id:'req', public_key:'A'.repeat(43), signature:'A'.repeat(86)});
    await assert.rejects(api.relay(proof.replace('req"', 'wrong"'),signal));
    if (lost === 'relay-proof') await assert.rejects(api.relay(proof,signal), /lost/);
    if (lost === 'relay-proof') {
      assert.equal(api.awaitingReceipt(), true);
      await assert.rejects(api.relay(proof.replace('AAAA', 'BBBB'),signal));
    }
    const fp = await api.relay(lost === 'relay-proof' ? null : proof,signal);
    assert.equal(api.awaitingReceipt(), false);
    await assert.rejects(api.confirm('wrong',signal));
    if (lost === 'relay-proof') await api.confirm(fp,signal);
    else await assert.rejects(api.confirm(fp,signal), lost === 'confirm' ? /attachment_unavailable/ : /lost/);
    await assert.rejects(api.confirm(fp,signal));
    assert.equal(calls.filter(op => op === 'relay-proof').length,1);
    assert.equal(calls.filter(op => op === 'confirm').length,1);
    assert.equal(calls.filter(op => op === 'submit').length,lost === 'confirm' ? 0 : 1);
  });
}

for (const state of ['checking', 'expired', 'pending_local_confirmation', 'wrong-id', 'stale']) {
  test('lost confirmation checks the original receipt before submission: ' + state, async () => {
    const {signal} = new AbortController();
    const calls: string[] = [];
    const api = createAttachmentAttempt(issuer, () => ({...token,expiresAt:Date.now()+10000}), signal,
      async url => {
        const op = String(url).split('/').pop()!;
        calls.push(op);
        if (op === 'confirm') throw new TypeError('network');
        return Response.json(op === 'proof-status' ? {received:true} : {
          request_id: op === 'status' && state === 'wrong-id' ? 'other' : 'req',
          expires_at: state === 'stale' ? 1 : 4000000000,
          status: state === 'wrong-id' || state === 'stale' ? 'checking' : state,
        }, {headers:{'Cache-Control':'private, No-Store , max-age=0'}});
      });
    await api.begin(signal);
    const fp = await api.relay(JSON.stringify({request_id:'req', public_key:'A'.repeat(43),
      signature:'A'.repeat(86)}), signal);
    const result = api.confirm(fp,signal);
    if (state === 'checking') await result;
    else await assert.rejects(result);
    await assert.rejects(api.confirm(fp,signal));
    assert.deepEqual(calls.slice(3), state === 'checking' ? ['confirm','status','submit'] : ['confirm','status']);
  });
}

test('cache directives inside a quoted value do not authorize a receipt', async () => {
  const {signal} = new AbortController();
  const api = createAttachmentAttempt(issuer, () => ({...token,expiresAt:Date.now()+10000}), signal,
    async () => Response.json({request_id:'req'}, {headers:{'Cache-Control':'private, foo="bar,no-store,baz"'}}));
  await assert.rejects(api.begin(signal));
});

for (const expires_at of [undefined, 1, '4000000000', 4000000000]) {
  test('direct confirmation requires a live integer expiry: ' + JSON.stringify(expires_at), async () => {
    const {signal} = new AbortController();
    const calls: string[] = [];
    const api = createAttachmentAttempt(issuer, () => ({...token,expiresAt:Date.now()+10000}), signal,
      async url => {
        const op = String(url).split('/').pop()!;
        calls.push(op);
        return Response.json(op === 'proof-status' ? {received:true} :
          {request_id:'req',status:'checking',expires_at}, {headers:{'Cache-Control':'no-store'}});
      });
    await api.begin(signal);
    const fp = await api.relay(JSON.stringify({request_id:'req', public_key:'A'.repeat(43),
      signature:'A'.repeat(86)}), signal);
    const result = api.confirm(fp,signal);
    if (expires_at === 4000000000) await result;
    else await assert.rejects(result);
    await assert.rejects(api.confirm(fp,signal));
    assert.deepEqual(calls.slice(3), expires_at === 4000000000 ? ['confirm','submit'] : ['confirm']);
  });
}

for (const outcome of ['published', 'lost', 'wrong receipt', 'logout']) {
  test('signed binding follows explicit comparison exactly once: ' + outcome, async () => {
    const auth = new AbortController();
    const {signal} = auth;
    const writes: unknown[] = [];
    let runner = '';
    let checks = 0;
    const api = createAttachmentAttempt(issuer, () => ({...token,expiresAt:Date.now()+10000}), signal,
      async (url, init) => {
        const op = String(url).split('/').pop();
        const json = (body: object) => Response.json(body, {headers:{'Cache-Control':'no-store'}});
        if (op === 'binding-status') {
          checks++;
          assert.deepEqual(JSON.parse(String(init?.body)),writes[0]);
          return json({registration_id:'req', runner_id:runner,status:'published'});
        }
        if (op === 'finalize-pairing') {
          writes.push(JSON.parse(String(init?.body)));
          if (outcome === 'lost') throw Error('lost');
          return json({registration_id: outcome === 'wrong receipt' ? 'other' : 'req', runner_id:runner,status:'published'});
        }
        if (op === 'proof-status') return json({received:true});
        return json({request_id:'req',expires_at:4000000000,...(op === 'submit'
          ? {status:'attached',runner_id:runner} : {status:'checking'})});
      });
    await api.begin(signal);
    const proof = {public_key:'A'.repeat(43), signature:'A'.repeat(86)};
    runner = await api.relay(JSON.stringify({...proof,request_id:'req'}),signal);
    const binding = {...proof,version:1,issuer,registration_id:'req',runner_id:runner,
      subject:'owner',pairing_account_id:'A'.repeat(43)};
    const text = JSON.stringify(binding);
    assert.throws(() => api.prepareBinding(text));
    await api.confirm(runner,signal);
    for (const change of [{issuer:'https://other.invalid'},{registration_id:'other'},{runner_id:'x'},
      {public_key:'B'.repeat(43)},{signature:'short'},{extra:true},{pairing_account_id:'bad'},{subject:'space here'}]) {
      assert.throws(() => api.prepareBinding(JSON.stringify({...binding,...change})));
    }
    const choice = api.prepareBinding(text);
    assert.equal(choice.fingerprint,runner);
    await assert.rejects(choice.check(signal));
    await assert.rejects(choice.publish('wrong',signal));
    assert.deepEqual(writes,[]);
    if (outcome === 'logout') auth.abort();
    const request = choice.publish(runner,signal);
    if (outcome === 'published') await request;
    else await assert.rejects(request);
    await assert.rejects(choice.publish(runner,signal));
    if (outcome === 'lost' || outcome === 'wrong receipt') {
      const reading = choice.check(signal);
      await assert.rejects(choice.check(signal));
      await reading;
      assert.equal(checks,1);
    }
    await assert.rejects(choice.check(signal));
    assert.deepEqual(writes,outcome === 'logout' ? [] : [binding]);
  });
}
