// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {readPublicPairingAccount, PairingContextDisabled} from '../static/public-pairing-context.ts';
import {createPublicPairedRunnerSelection} from '../static/public-account-paired-selection.ts';

const runner = {registrationId: 'reg', runnerId: 'runner'};
const account = 'A'.repeat(43);
const success = (body: unknown, headers: HeadersInit = {'Cache-Control': 'no-store'}) =>
  Response.json(body, {headers});

test('pairing account lookup is exact, bounded, and precedes selection', async () => {
  const calls: string[] = [];
  const found = await readPublicPairingAccount(async (path, init) => {
    calls.push(String(path));
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), {registration_id: 'reg', runner_id: 'runner'});
    assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
    return success({pairing_account_id: account});
  }, runner, new AbortController().signal);
  assert.equal(found, account);
  assert.deepEqual(calls, ['/coordination/v1/pairing-context']);
});

test('disabled and refused lookup never spend a one-use runner selection', async () => {
  const qr = JSON.stringify({version: 1, runner_public_key: Buffer.alloc(32, 1).toString('base64url'),
    pairing_challenge: Buffer.alloc(32, 2).toString('base64url')});
  for (const [status, expected] of [[404, 'unpaired'], [403, 'unavailable'], [401, 'unavailable'],
    [503, 'unavailable']] as const) {
    const calls: string[] = [];
    const choose = createPublicPairedRunnerSelection(async path => {
      calls.push(String(path));
      return new Response(null, {status});
    }, {enabled: true, resolve: async () => ({localQr: qr, browserCertificate: {} as RTCCertificate}),
      chooseSession: async () => null, attachTransport: () => {}, followState: () => {}},
    new AbortController().signal);
    assert.equal(await choose(runner, new AbortController().signal), expected);
    assert.deepEqual(calls, ['/coordination/v1/pairing-context']);
  }
});

test('malformed, foreign-shaped, noncanonical and oversized lookup replies fail closed', async () => {
  const bodies: unknown[] = [{pairing_account_id: account, subject: 'foreign'}, {account_namespace: account},
    {pairing_account_id: 'B'.repeat(43)}, {pairing_account_id: 'A'.repeat(42)},
    {pairing_account_id: 'A'.repeat(43), extra: 'x'}, {pairing_account_id: 'A'.repeat(500)}];
  for (const body of bodies) await assert.rejects(readPublicPairingAccount(async () => success(body), runner,
    new AbortController().signal), /pairing_context_invalid/);
  await assert.rejects(readPublicPairingAccount(async () => success({pairing_account_id: account}, {}), runner,
    new AbortController().signal), /pairing_context_invalid/);
  await assert.rejects(readPublicPairingAccount(async () => new Response(null, {status: 404}), runner,
    new AbortController().signal), PairingContextDisabled);
});
