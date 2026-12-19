// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {createPublicAccountRenewal} from '../static/public-account-bearer.ts';
import {createPublicPairedRunnerSelection, unsupportedScopedRequest} from '../static/public-account-paired-selection.ts';
import type {PublicPairedRunnerBridge} from '../static/public-account-paired-selection.ts';

const runner = {registrationId: 'reg', runnerId: 'runner'};
const qr = JSON.stringify({version: 1, runner_public_key: Buffer.alloc(32, 1).toString('base64url'),
  pairing_challenge: Buffer.alloc(32, 2).toString('base64url')});

test('native inventory alone cannot return fabricated MeshUI DTOs', async () => {
  await assert.rejects(unsupportedScopedRequest('/api/sessions'), /remote_scoped_request_unsupported/);
});

test('public pairing remains unavailable without an explicit trusted bridge', async () => {
  let posts = 0;
  const select = createPublicPairedRunnerSelection(async () => { posts++; throw new Error('unexpected'); },
    undefined, new AbortController().signal);
  assert.equal(await select(runner, new AbortController().signal), 'unpaired');
  assert.equal(posts, 0);
});

test('a refused pairing account never opens the local QR or certificate provider', async () => {
  let resolved = false;
  const bridge: PublicPairedRunnerBridge = {enabled: true,
    resolve: async () => { resolved = true; return null; },
    chooseSession: async () => null, attachTransport: () => {}, followState: () => {}};
  const select = createPublicPairedRunnerSelection(async path => {
    assert.equal(path, '/coordination/v1/pairing-context');
    return new Response(null, {status: 403});
  }, bridge, new AbortController().signal);
  assert.equal(await select(runner, new AbortController().signal), 'unavailable');
  assert.equal(resolved, false);
});

test('invalid local QR and relay config fail before the selection mutation', async () => {
  let posts = 0;
  const fetcher = async (path: RequestInfo | URL) => {
    if (path === '/coordination/v1/pairing-context') return Response.json({pairing_account_id: 'A'.repeat(43)},
      {headers: {'Cache-Control': 'no-store'}});
    posts++; throw new Error('unexpected selection');
  };
  const base: PublicPairedRunnerBridge = {
    enabled: true,
    resolve: async () => ({localQr: '{}',
      browserCertificate: {} as RTCCertificate}),
    chooseSession: async () => null, attachTransport: () => {}, followState: () => {},
  };
  assert.equal(await createPublicPairedRunnerSelection(fetcher, base, new AbortController().signal)(runner,
    new AbortController().signal), 'unpaired');
  const relay: PublicPairedRunnerBridge = {...base,
    resolve: async () => ({localQr: qr,
      browserCertificate: {} as RTCCertificate,
      rtcConfig: {iceTransportPolicy: 'relay'}})};
  assert.equal(await createPublicPairedRunnerSelection(fetcher, relay, new AbortController().signal)(runner,
    new AbortController().signal), 'unpaired');
  const missingDirectProvider: PublicPairedRunnerBridge = {...base, interactiveMesh: true,
    resolve: async () => ({localQr: qr, browserCertificate: {} as RTCCertificate})};
  assert.equal(await createPublicPairedRunnerSelection(fetcher, missingDirectProvider,
    new AbortController().signal)(runner, new AbortController().signal), 'unpaired');
  assert.equal(posts, 0);
});

test('interactive page admits one selection at a time and releases pre-mutation failures', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let resolutions = 0;
  const bridge: PublicPairedRunnerBridge = {
    enabled: true, interactiveMesh: true,
    resolve: async () => { resolutions++; markStarted(); await pending; return null; },
    chooseSession: async () => null, attachTransport: () => {}, followState: () => {},
  };
  const select = createPublicPairedRunnerSelection(async path => {
    assert.equal(path, '/coordination/v1/pairing-context');
    return Response.json({pairing_account_id: 'A'.repeat(43)}, {headers: {'Cache-Control': 'no-store'}});
  },
    bridge, new AbortController().signal);
  const first = select(runner, new AbortController().signal);
  assert.equal(await select(runner, new AbortController().signal), 'unavailable');
  await started;
  assert.equal(resolutions, 1);
  release();
  assert.equal(await first, 'unpaired');
  assert.equal(await select(runner, new AbortController().signal), 'unpaired');
  assert.equal(resolutions, 2);
});

test('one explicit selection reports pending; failed proof cannot attach or POST again', async () => {
  let posts = 0, attachments = 0;
  const states: string[] = [];
  const attempt = new AbortController();
  const bridge: PublicPairedRunnerBridge = {
    enabled: true, interactiveMesh: true,
    resolve: async (_runner, account) => {
      assert.equal(account, 'A'.repeat(43), 'trusted provider receives the exact server-scoped identity');
      return {localQr: qr, browserCertificate: {} as RTCCertificate, directScopedInventory: true};
    },
    chooseSession: async () => null,
    attachTransport: () => { attachments++; },
    followState: (_runner, state, signal) => {
      assert.equal(signal, attempt.signal);
      states.push(state);
      throw new Error('host_follow_callback_failed');
    },
  };
  const select = createPublicPairedRunnerSelection(async (path, init) => {
    posts++;
    if (path === '/coordination/v1/pairing-context') return Response.json({pairing_account_id: 'A'.repeat(43)},
      {headers: {'Cache-Control': 'no-store'}});
    assert.equal(path, '/coordination/v1/select');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), {registration_id: 'reg', runner_id: 'runner'});
    assert.equal(String(init?.body).includes('browser_sha256'), false);
    return Response.json({id: 'A'.repeat(43)}, {status: 201});
  }, bridge, new AbortController().signal);
  assert.equal(await select(runner, attempt.signal), 'pending');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(states, ['failed']);
  assert.equal(attachments, 0);
  assert.equal(posts, 2);
  assert.equal(await select(runner, new AbortController().signal), 'unavailable');
  assert.equal(posts, 2);
  await new Promise(resolve => setImmediate(resolve));
});

test('a fresh selection wrapper cannot reuse the same local QR after a failed proof', async () => {
  let mutations = 0;
  let account = 'A'.repeat(43);
  const freshQr = JSON.stringify({version: 1, runner_public_key: Buffer.alloc(32, 3).toString('base64url'),
    pairing_challenge: Buffer.alloc(32, 4).toString('base64url')});
  const bridge: PublicPairedRunnerBridge = {enabled: true,
    resolve: async () => ({localQr: freshQr, browserCertificate: {} as RTCCertificate}),
    chooseSession: async () => null, attachTransport: () => {}, followState: () => {}};
  const fetcher = async (path: RequestInfo | URL) => {
    if (path === '/coordination/v1/pairing-context') return Response.json({pairing_account_id: account},
      {headers: {'Cache-Control': 'no-store'}});
    mutations++;
    return Response.json({id: 'A'.repeat(43)}, {status: 201});
  };
  const first = createPublicPairedRunnerSelection(fetcher, bridge, new AbortController().signal);
  assert.equal(await first(runner, new AbortController().signal), 'pending');
  assert.equal(mutations, 1);
  account = 'A'.repeat(42) + 'E';
  const second = createPublicPairedRunnerSelection(fetcher, bridge, new AbortController().signal);
  assert.equal(await second(runner, new AbortController().signal), 'unavailable');
  assert.equal(mutations, 1);
});

test('a failed QR digest leaves selection unavailable and unclaimed', async t => {
  t.mock.method(crypto.subtle, 'digest', async () => { throw new Error('digest unavailable'); });
  const bridge: PublicPairedRunnerBridge = {enabled: true,
    resolve: async () => ({localQr: qr, browserCertificate: {} as RTCCertificate}),
    chooseSession: async () => null, attachTransport: () => {}, followState: () => {}};
  const paths: string[] = [];
  const select = createPublicPairedRunnerSelection(async path => {
    paths.push(String(path));
    return Response.json({pairing_account_id: 'A'.repeat(43)}, {headers: {'Cache-Control': 'no-store'}});
  }, bridge, new AbortController().signal);
  const signal = new AbortController().signal;
  assert.equal(await select(runner, signal), 'unavailable');
  assert.equal(select.wasClaimed?.(signal), false);
  assert.deepEqual(paths, ['/coordination/v1/pairing-context']);
});

test('renewal requires an enabled interactive host and rejects mixed proof sources before selection', async () => {
  let posts = 0;
  const fetcher = async (path: RequestInfo | URL) => {
    if (path === '/coordination/v1/pairing-context') return Response.json({pairing_account_id: 'A'.repeat(43)},
      {headers: {'Cache-Control': 'no-store'}});
    posts++;
    throw new Error('unexpected selection');
  };
  for (const mode of ['disabled', 'read-only', 'mixed', 'lost']) {
    const renewalStore = {renewalDigest: async () => mode === 'lost' ? null : 'A'.repeat(43)} as unknown as import('../static/hosted-browser-certificate.ts').HostedRunnerCertificateStore;
    const bridge: PublicPairedRunnerBridge = {
      enabled: true, ...(mode === 'read-only' ? {} : {interactiveMesh: true as const}),
      resolve: async () => ({renewalStore, browserCertificate: {} as RTCCertificate,
        directScopedInventory: true as const, ...(mode === 'mixed' ? {localQr: qr} : {})}),
      chooseSession: async () => null, attachTransport: () => {}, followState: () => {},
    };
    const select = createPublicPairedRunnerSelection(fetcher, bridge, new AbortController().signal,
      createPublicAccountRenewal('https://login.example', () => null, mode !== 'disabled', fetcher));
    assert.equal(await select(runner, new AbortController().signal), 'unpaired');
  }
  assert.equal(posts, 0);
});
