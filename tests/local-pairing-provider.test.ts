// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync,
  writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createLocalPairingProvider} from '../backend/readonly-runner/local-pairing-provider.ts';
import {parseSignedEnvelope, verifySignedEnvelope} from '../static/local-pairing-v1.ts';

const fingerprint = Uint8Array.from({length: 32}, (_, i) => i + 1);
const challenge = Uint8Array.from({length: 32}, (_, i) => 255 - i);
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mesh-local-pairing-'));
  const statePath = path.join(root, 'private', 'provider.json');
  let now = 1_800_000_000;
  let mono = 10_000;
  let certExpiryOffset = 30 * 86400;
  let approved = true;
  let confirmations = 0;
  let onConfirm: (() => void) | undefined;
  const options = {statePath, account: 'local-account', nowSeconds: () => now, monotonicNowMs: () => mono,
    browserCertificateExpiresMs: () => (now + certExpiryOffset) * 1000,
    confirm: async (request: {account: string; registration: string; runner: string;
      browserFingerprint: Uint8Array; pairingChallenge: Uint8Array; expiresAtSeconds: number}) => {
      confirmations++;
      assert.equal(request.account, 'local-account');
      assert.equal(request.registration, 'registration-1');
      assert.equal(request.runner, 'runner-1');
      assert.deepEqual(request.browserFingerprint, fingerprint);
      assert.deepEqual(request.pairingChallenge, challenge);
      onConfirm?.();
      return approved;
    }};
  return {root, statePath, options, setNow: (value: number) => { now = value; },
    setMono: (value: number) => { mono = value; }, deny: () => { approved = false; },
    allow: () => { approved = true; },
    setCertificateExpiryOffset: (seconds: number) => { certExpiryOffset = seconds; },
    duringConfirm: (action?: () => void) => { onConfirm = action; },
    confirmations: () => confirmations};
}
const request = () => ({registration: 'registration-1', runner: 'runner-1',
  browserFingerprint: Uint8Array.from(fingerprint), pairingChallenge: Uint8Array.from(challenge)});

test('creates a private Ed25519 identity, persists first approval, and recovers it after restart', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const decision = await provider.authorize(request());
  assert.ok(decision);
  assert.equal(decision.mode, 'new');
  assert.equal(decision.operatorConfirmed, true);
  assert.deepEqual(decision.localChallenge, challenge);
  assert.ok(decision.approvalEnvelope);
  const envelope = parseSignedEnvelope(decision.approvalEnvelope);
  assert.equal(envelope.kind, 'pairing_approval_v1');
  assert.equal(await verifySignedEnvelope(envelope, decision.runnerPublicKey), true);
  const directoryInfo = lstatSync(path.dirname(f.statePath));
  const stateInfo = lstatSync(f.statePath);
  assert.equal(directoryInfo.mode & 0o777, 0o700);
  assert.equal(stateInfo.mode & 0o777, 0o600);
  const restarted = await createLocalPairingProvider(f.options);
  assert.equal(await restarted.authorize(request()), null, 'a persisted one-use challenge cannot be replayed');
  const existing = await restarted.authorize({...request(), pairingChallenge: undefined});
  assert.ok(existing);
  assert.equal(existing.mode, 'existing');
  assert.deepEqual(existing.runnerPublicKey, decision.runnerPublicKey);
  assert.equal(await verifySignedEnvelope(parseSignedEnvelope(existing.approvalEnvelope), existing.runnerPublicKey), true);
  assert.equal(f.confirmations(), 1);
});

test('denial and expired consent consume no challenge or create an approval', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  f.deny();
  assert.equal(await provider.authorize(request()), null);
  f.allow();
  f.duringConfirm(() => f.setMono(10_000 + 5 * 60_000));
  const expiredConsent = await provider.authorize(request());
  assert.equal(expiredConsent, null);
  f.setMono(11_000);
  f.duringConfirm();
  f.allow();
  const retry = await provider.authorize(request());
  assert.ok(retry);
  assert.equal(retry.mode, 'new');
});

test('concurrent first starts use the identity that won create-if-absent', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const [first, second] = await Promise.all([
    createLocalPairingProvider(f.options), createLocalPairingProvider(f.options),
  ]);
  const decision = await first.authorize(request());
  assert.ok(decision);
  const recovered = await second.authorize({...request(), pairingChallenge: undefined});
  assert.ok(recovered);
  assert.deepEqual(recovered.runnerPublicKey, decision.runnerPublicKey);
});

test('one-use challenge consumption is atomic across provider instances', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const first = await createLocalPairingProvider(f.options);
  const second = await createLocalPairingProvider(f.options);
  const results = await Promise.all([first.authorize(request()), second.authorize(request())]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(f.confirmations(), 2);
  const restarted = await createLocalPairingProvider(f.options);
  assert.equal(await restarted.authorize(request()), null);
});

test('a crashed-owner lock fails closed until an operator removes it', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const lockPath = `${f.statePath}.lock`;
  writeFileSync(lockPath, JSON.stringify({pid: 2_147_483_647, nonce: 'dead-owner'}), {mode: 0o600});
  assert.equal(await provider.authorize(request()), null);
  assert.ok(lstatSync(lockPath).isFile());
  rmSync(lockPath);
  const decision = await provider.authorize(request());
  assert.ok(decision);
  assert.equal(lstatSync(lockPath, {throwIfNoEntry: false}), undefined);
});

test('an aged lock held by another live process is never reclaimed', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const lockPath = `${f.statePath}.lock`;
  const child = spawn(process.execPath, ['-e',
    'const fs=require("node:fs");const fd=fs.openSync(process.argv[1],"wx",0o600);' +
    'fs.writeSync(fd,JSON.stringify({pid:process.pid,nonce:"held"}));process.stdout.write("READY\\n");' +
    'setInterval(()=>{},1000);', lockPath], {stdio: ['ignore', 'pipe', 'ignore']});
  try {
    await new Promise<void>((resolve, reject) => {
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('READY')) resolve();
      });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`lock holder exited early (${code})`)));
    });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lockPath, old, old);
    assert.equal(await provider.authorize(request()), null);
    assert.equal(child.exitCode, null);
    assert.ok(lstatSync(lockPath).isFile());
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      await exited;
    }
  }
});

test('expired existing approvals and changed fingerprints fail closed', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const first = await provider.authorize(request());
  assert.ok(first);
  f.setNow(1_800_000_000 + 7 * 86400);
  assert.equal(await provider.authorize({...request(), pairingChallenge: undefined}), null);
  f.setNow(1_800_000_000 + 100);
  const different = Uint8Array.from(fingerprint); different[0] ^= 0xff;
  assert.equal(await provider.authorize({...request(), pairingChallenge: undefined, browserFingerprint: different}), null);
});

test('rejects permissive or symbolic-link state files without exposing their contents', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const decision = await provider.authorize(request());
  assert.ok(decision);
  const saved = readFileSync(f.statePath);
  chmodSync(f.statePath, 0o644);
  await assert.rejects(createLocalPairingProvider(f.options), /pairing_local_approval_invalid/);
  chmodSync(f.statePath, 0o600);
  const target = path.join(path.dirname(f.statePath), 'target');
  writeFileSync(target, saved, {mode: 0o600});
  rmSync(f.statePath);
  symlinkSync(target, f.statePath);
  await assert.rejects(createLocalPairingProvider(f.options), /pairing_local_approval_invalid/);
});

test('authorization rechecks state permissions and identity after provider startup', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  chmodSync(f.statePath, 0o644);
  await assert.rejects(provider.authorize(request()), /pairing_local_approval_invalid/);
  chmodSync(f.statePath, 0o600);
  const state = JSON.parse(readFileSync(f.statePath, 'utf8')) as {privateKeyPkcs8: string};
  state.privateKeyPkcs8 = Buffer.alloc(Buffer.from(state.privateKeyPkcs8, 'base64').length, 7).toString('base64');
  writeFileSync(f.statePath, JSON.stringify({...state, schema: 1, approvals: [], consumedChallenges: []}), {mode: 0o600});
  await assert.rejects(provider.authorize(request()), /pairing_local_approval_invalid/);
});

test('state reads reject oversized files before reading their contents', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  await createLocalPairingProvider(f.options);
  truncateSync(f.statePath, 128 * 1024 * 1024);
  await assert.rejects(createLocalPairingProvider(f.options), /pairing_local_approval_invalid/);
});

test('stored challenge retention is capped without evicting old one-use markers', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const state = JSON.parse(readFileSync(f.statePath, 'utf8')) as {consumedChallenges: string[]};
  state.consumedChallenges = Array.from({length: 1800}, () => 'ab'.repeat(32));
  writeFileSync(f.statePath, JSON.stringify({...state, schema: 1, privateKeyPkcs8:
    (JSON.parse(readFileSync(f.statePath, 'utf8')) as {privateKeyPkcs8: string}).privateKeyPkcs8,
  approvals: []}), {mode: 0o600});
  await assert.rejects(provider.authorize(request()), /pairing_local_approval_invalid/);
  const after = JSON.parse(readFileSync(f.statePath, 'utf8')) as {consumedChallenges: string[]};
  assert.equal(after.consumedChallenges.length, 1800);
  assert.ok(after.consumedChallenges.every(value => value === 'ab'.repeat(32)));
});

test('approval time and peer certificate expiry are revalidated after confirmation', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  f.duringConfirm(() => f.setNow(1_800_000_000 + 7 * 86400));
  assert.equal(await provider.authorize(request()), null);
  f.setNow(1_800_000_000);
  f.duringConfirm(() => f.setCertificateExpiryOffset(0));
  assert.equal(await provider.authorize(request()), null);
  f.setCertificateExpiryOffset(30 * 86400);
  f.duringConfirm();
  const allowed = await provider.authorize(request());
  assert.ok(allowed);
});

