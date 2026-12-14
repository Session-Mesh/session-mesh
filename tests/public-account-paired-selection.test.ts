// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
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

test('invalid local QR and relay config fail before the selection mutation', async () => {
  let posts = 0;
  const fetcher = async () => { posts++; throw new Error('unexpected'); };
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
  let resolutions = 0;
  const bridge: PublicPairedRunnerBridge = {
    enabled: true, interactiveMesh: true,
    resolve: async () => { resolutions++; await pending; return null; },
    chooseSession: async () => null, attachTransport: () => {}, followState: () => {},
  };
  const select = createPublicPairedRunnerSelection(async () => { throw new Error('unexpected network'); },
    bridge, new AbortController().signal);
  const first = select(runner, new AbortController().signal);
  assert.equal(await select(runner, new AbortController().signal), 'unavailable');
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
    resolve: async () => ({localQr: qr,
      browserCertificate: {} as RTCCertificate, directScopedInventory: true}),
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
