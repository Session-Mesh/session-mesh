// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {CoordinationError} from '../static/runner-coordination-client.ts';
import {distinctInvites, serveConnections, leasedCoordination, idleLease, machineIdentity, parseLease} from '../backend/readonly-runner/runner-credential.ts';

test('machine credentials use authenticated loopback TLS and stop after failed issuance', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'runner-mtls-'));
  try {
    writeFileSync(join(cwd, 'test.cnf'), [
      '[req]', 'distinguished_name=dn', 'x509_extensions=ext', '[dn]', '[ext]',
      'subjectAltName=IP:127.0.0.1', 'basicConstraints=CA:TRUE',
    ].join('\n') + '\n');
    for (const name of ['issuer', 'machine', 'transport']) {
      execFileSync('openssl', ['req', '-config', 'test.cnf', '-x509', '-newkey', 'rsa:2048',
        '-nodes', '-days', '1', '-subj', '/CN=' + name, '-keyout', name + '.key', '-out', name + '.pem'],
      {cwd, stdio: 'ignore'});
      chmodSync(join(cwd, name + '.key'), 0o600);
    }
    // Node loads the trust roots at startup. Limit the extra test root to this child.
    execFileSync(process.execPath, ['--experimental-strip-types',
      fileURLToPath(new URL('./runner-credential-loopback.ts', import.meta.url))], {
      cwd, timeout: 30000, env: {NODE_EXTRA_CA_CERTS: join(cwd, 'issuer.pem')},
    });
  } finally { rmSync(cwd, {recursive: true, force: true}); }
});

test('machine identity uses a separate HTTPS authority on the coordinator host', () => {
  const base = new URL('https://example.invalid');
  const identity = {origin: 'https://example.invalid:9443', certificatePath: '/cert', privateKeyPath: '/key'};
  assert.deepEqual(machineIdentity(identity, base), identity);
  for (const origin of [base.origin, 'http://example.invalid:9443', 'https://other.invalid:9443',
    identity.origin + '/redirect', identity.origin + '?query', 'https://user@example.invalid:9443'])
    assert.throws(() => machineIdentity({...identity, origin}, base));
  assert.throws(() => machineIdentity({...identity, privateKeyPath: 'relative'}, base));
  assert.throws(() => machineIdentity({...identity, subject: 'other'}, base));
});

test('accept only a bounded five minute credential', () => {
  const reply = {token_type: 'Bearer', access_token: 'synthetic.test', expires_in: 300};
  assert.equal(parseLease(JSON.stringify(reply)), reply.access_token);
  for (const patch of [{expires_in: 3600}, {token_type: 'Basic'}, {access_token: ''},
    {access_token: 'bad\nvalue'}, {access_token: 'a'.repeat(4097)}, {extra: 1}])
    assert.throws(() => parseLease(JSON.stringify({...reply, ...patch})));
});

test('concurrent calls share one renewal and preserve an in-flight snapshot', async () => {
  let now = 0, calls = 0;
  const get = idleLease(async () => ++calls, () => now);
  const selected = await get();
  now = 239999;
  assert.equal(await get(), 1);
  now++;
  assert.deepEqual(await Promise.all([get(), get()]), [2, 2]);
  assert.equal(selected, 1);
  assert.equal(calls, 2);
});

test('uncertain issuance is never retried even after expiration', async () => {
  let now = 0, calls = 0;
  const get = idleLease(async () => { calls++; throw new Error('interrupted'); }, () => now);
  await assert.rejects(get());
  now += 600000;
  await assert.rejects(get());
  assert.equal(calls, 1);
});

test('only completed attachments return to listening, without replay on failure or shutdown', async () => {
  const calls: string[] = [];
  const reset = () => { calls.push('reset'); };
  const once = async () => { calls.push('attach'); };
  await serveConnections(false, undefined, once, reset);
  assert.deepEqual(calls, ['attach']);
  calls.length = 0;
  await assert.rejects(serveConnections(true, undefined, async () => {
    await once();
    if (calls.length > 1) throw new Error('uncertain');
  }, reset), /uncertain/);
  assert.deepEqual(calls, ['attach', 'reset', 'attach']);
  calls.length = 0;
  const controller = new AbortController();
  await serveConnections(true, controller.signal, async () => {
    await once();
    controller.abort();
  }, reset);
  await serveConnections(true, controller.signal, once, reset);
  assert.deepEqual(calls, ['attach']);
});

test('delayed teardown prevents the next selection and a teardown failure is final', async () => {
  let release!: () => void;
  const closing = new Promise<void>(resolve => { release = resolve; });
  let calls = 0, resets = 0;
  const run = serveConnections(true, undefined, async () => {
    try { calls++; }
    finally {
      await closing;
      if (calls === 2) throw new Error('close failed');
    }
  }, () => { resets++; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([calls, resets], [1, 0]);
  release();
  await assert.rejects(run, /close failed/);
  assert.deepEqual([calls, resets], [2, 1]);
});

test('a late selection renews between operations without repeating a request', async () => {
  let now = 0, calls = 0;
  const trace: string[] = [];
  const client = leasedCoordination(async () => {
    const n = ++calls;
    now += 1_000;
    return {
      async invite() { trace.push('invite ' + n); return 'item'; },
      async accept(id) { trace.push('accept ' + id + n); now += 20_000; return null; },
      async submit(id, seq) { trace.push('submit ' + id + n + '/' + seq); },
      async receive(id, after) { trace.push('receive ' + id + n + '/' + after); return []; },
    };
  }, () => now);
  await client.invite('runner', 'registration');
  now = 240_999;
  const id = await client.invite('runner', 'registration');
  assert.ok(id);
  await client.accept(id);
  await client.submit(id, 0, {});
  now += 90_000;
  await client.receive(id, -1);
  assert.deepEqual(trace, ['invite 1', 'invite 1', 'accept item1', 'submit item2/0', 'receive item2/-1']);
  assert.equal(calls, 2);
});

test('uncertain submit ends the selection without replay or renewal', async () => {
  let now = 0, calls = 0, submissions = 0;
  const client = leasedCoordination(async () => {
    calls++;
    return {
      async invite() { return 'item'; },
      async accept() { return null; },
      async submit() { submissions++; now += 300_000; throw new Error('lost receipt'); },
      async receive() { return []; },
    };
  }, () => now);
  await assert.rejects(serveConnections(true, undefined, async () => {
    await client.submit('item', 0, {});
  }, () => assert.fail('must not reset after failure')), /lost receipt/);
  assert.equal(submissions, 1);
  assert.equal(calls, 1);
});

test('browser renewal shares the machine lease with the accepted selection', async () => {
  const {runnerEndpoints} = await import('../backend/readonly-runner/runner-renewal-client.ts');
  let now = 0, issued = 0;
  const trace: string[] = [];
  const issue = async () => 'synthetic-' + ++issued;
  const issuer = 'https://login.example';
  const root = '/coordination-lab/v1/browser-renewal/' as const;
  const signal = AbortSignal.timeout(5000);
  assert.equal(runnerEndpoints(issuer, issue).renewal, null);
  const {coordination, renewal} = runnerEndpoints(issuer, issue, {
    enabled: true, now: () => now,
    async fetcher(input, init) {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      trace.push(path + ' ' + request.headers.get('authorization'));
      if (path.endsWith('/invite')) return Response.json({id: 'selected'});
      assert.equal((await request.json()).id, 'selected');
      if (path.endsWith('/accept')) return Response.json({status: 'accepted'});
      if (path.endsWith('/submit')) throw new Error('lost receipt');
      return new Response(null, {status: 204});
    },
  });
  assert.ok(renewal);
  await assert.rejects(renewal(`${root}receive`, '{}', AbortSignal.abort()));
  await assert.rejects(renewal(`${root}receive`, "", signal), /invalid_renewal_request/);
  assert.equal(issued, 0);
  const id = await coordination.invite('runner', 'registration');
  assert.ok(id);
  now = 239_000;
  await coordination.accept(id);
  now = 241_000;
  await Promise.all([renewal(`${root}receive`, JSON.stringify({id}), signal),
    coordination.invite('runner', 'registration')]);
  await assert.rejects(renewal(`${root}submit`, JSON.stringify({id}), signal), /lost receipt/);
  assert.equal(issued, 2);
  assert.deepEqual(trace.slice(0, 2), ['/coordination/v1/invite Bearer synthetic-1',
    '/coordination/v1/accept Bearer synthetic-1']);
  assert.deepEqual(trace.slice(2, 4).sort(), ['/coordination/browser-renewal/v1/receive Bearer synthetic-2',
    '/coordination/v1/invite Bearer synthetic-2']);
  assert.equal(trace.length, 5);
  assert.equal(trace[4], '/coordination/browser-renewal/v1/submit Bearer synthetic-2');
});

test('an immediate repeat of the last selection fails before accept even after idle polls', async () => {
  const ids = ['one', null, 'one'];
  const accepted: string[] = [];
  const client = distinctInvites({
    async invite() { return ids.shift() ?? null; },
    async accept(id) { accepted.push(id); return null; },
    async submit() {}, async receive() { return []; },
  });
  const pick = async () => {
    const id = await client.invite('runner', 'registration');
    if (id) await client.accept(id);
  };
  await pick();
  await pick();
  await assert.rejects(pick(), /coordination_invite_response_invalid/);
  assert.deepEqual(accepted, ['one']);
});

test('quitting a listening machine runner cancels only its own invitation wait', async () => {
  const quit = new AbortController();
  let attempts = 0;
  const reset = () => assert.fail('shutdown must not begin a new selection');
  await serveConnections(true, quit.signal, async () => {
    attempts++;
    quit.abort();
    throw new CoordinationError('invite', true, quit.signal.reason);
  }, reset);
  assert.equal(attempts, 1);
  for (const error of [
    new CoordinationError('invite', true, AbortSignal.abort().reason),
    new CoordinationError('invite', true),
    new CoordinationError('accept', true, quit.signal.reason),
    new Error('writer failed'),
  ]) {
    const stop = new AbortController();
    await assert.rejects(serveConnections(true, stop.signal, async () => {
      stop.abort(quit.signal.reason);
      throw error;
    }, reset), (caught: unknown) => caught === error);
  }
});

test('one-shot invitation cancellation still propagates', async () => {
  const controller = new AbortController();
  const reason = new Error('one-shot cancellation');
  const error = new CoordinationError('invite', true, reason);
  await assert.rejects(serveConnections(false, controller.signal, async () => {
    controller.abort(reason);
    throw error;
  }, () => assert.fail('unexpected reset')), (caught: unknown) => caught === error);
});
