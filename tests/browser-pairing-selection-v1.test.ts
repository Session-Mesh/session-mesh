// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyBrowserInvitation, selectBrowserInvitation} from '../static/browser-pairing-selection-v1.ts';

const qr = JSON.stringify({version: 1, runner_public_key: 'A'.repeat(42) + 'A',
  pairing_challenge: 'A'.repeat(42) + 'A'});
const signal = new AbortController().signal;

test('local invitation stays distinct from signed pairing and selects the exact tuple once', async () => {
  const invitation = verifyBrowserInvitation('account', 'registration', 'runner', qr);
  assert.equal(invitation.state, 'invitation_verified');
  const calls: Array<{path: string; init: RequestInit}> = [];
  const pending = await selectBrowserInvitation(invitation, async (path, init) => {
    calls.push({path, init});
    return Response.json({id: 'A'.repeat(43)}, {status: 201});
  }, signal);
  assert.equal(pending.state, 'selection_pending');
  assert.deepEqual(pending.selection, {id: 'A'.repeat(43), registrationId: 'registration', runnerId: 'runner'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.path, '/coordination/v1/select');
  assert.equal(calls[0]?.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)),
    {registration_id: 'registration', runner_id: 'runner'});
  assert.equal(String(calls[0]?.init.body).includes('pin'), false);
});

test('invalid QR, substituted tuple, malformed and oversized select replies fail closed', async () => {
  assert.throws(() => verifyBrowserInvitation('account', 'registration', 'runner', '{}'));
  const invitation = verifyBrowserInvitation('account', 'registration', 'runner', qr);
  await assert.rejects(selectBrowserInvitation({...invitation, runnerId: ''}, async () =>
    Response.json({id: 'A'.repeat(43)}, {status: 201}), signal));
  for (const body of [JSON.stringify({id: 'A'.repeat(43), browser_sha256: 'pin'}),
    JSON.stringify({id: 'A'.repeat(43), padding: 'x'.repeat(300)}),
    JSON.stringify({id: 'invalid'})]) {
    await assert.rejects(selectBrowserInvitation(invitation, async () =>
      new Response(body, {status: 201}), signal));
  }
  const aborted = new AbortController(); aborted.abort();
  let called = false;
  await assert.rejects(selectBrowserInvitation(invitation, async () => {
    called = true; return Response.json({id: 'A'.repeat(43)}, {status: 201});
  }, aborted.signal));
  assert.equal(called, false);
});

test('uncertain selection response is not replayed', async () => {
  const invitation = verifyBrowserInvitation('account', 'registration', 'runner', qr);
  let calls = 0;
  await assert.rejects(selectBrowserInvitation(invitation, async () => {
    calls++; throw new Error('network_lost_after_commit');
  }, signal), /network_lost_after_commit/);
  assert.equal(calls, 1);
});
