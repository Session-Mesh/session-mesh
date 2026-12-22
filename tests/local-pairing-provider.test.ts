// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync,
  writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startManagedV1Interactive} from '../backend/readonly-runner/managed-v1-interactive.ts';
import {ownerControlAllowed, ownerDocumentAuthority} from '../backend/readonly-runner/managed-v1-consent.ts';
import {approvalDigest} from '../static/browser-renewal-v1.ts';
import {createLocalPairingProvider, type LocalPairingDecision} from '../backend/readonly-runner/local-pairing-provider.ts';
import {decodeBase64url32, encodeApprovalInput, parseApprovalInput, parseSignedEnvelope, sha256Bytes,
  verifySignedEnvelope} from
  '../static/local-pairing-v1.ts';

const fingerprint = Uint8Array.from({length: 32}, (_, i) => i + 1);
const challenge = Uint8Array.from({length: 32}, (_, i) => 255 - i);
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mesh-local-pairing-'));
  const statePath = path.join(root, 'private', 'provider.json');
  let now = 1_800_000_000;
  let nowSource = () => now;
  let mono = 10_000;
  let monotonicSequence: number[] | undefined;
  let monotonicIndex = 0;
  let certExpiryOffset = 30 * 86400;
  let approved = true;
  let confirmations = 0;
  let expectedChallenge = challenge;
  let expectedRegistration = 'registration-1';
  let onConfirm: (() => void) | undefined;
  let consentBarrier: {entered: () => void; wait: Promise<void>} | undefined;
  const options = {statePath, account: 'local-account', nowSeconds: () => nowSource(), monotonicNowMs: () =>
      monotonicSequence ? monotonicSequence[Math.min(monotonicIndex++, monotonicSequence.length - 1)]! : mono,
    browserCertificateExpiresMs: () => (now + certExpiryOffset) * 1000,
    confirm: async (request: {account: string; registration: string; runner: string;
      browserFingerprint: Uint8Array; pairingChallenge: Uint8Array; expiresAtSeconds: number}) => {
      confirmations++;
      assert.equal(request.account, 'local-account');
      assert.equal(request.registration, expectedRegistration);
      assert.equal(request.runner, 'runner-1');
      assert.deepEqual(request.browserFingerprint, fingerprint);
      assert.deepEqual(request.pairingChallenge, expectedChallenge);
      onConfirm?.();
      if (consentBarrier) { consentBarrier.entered(); await consentBarrier.wait; }
      return approved;
    }};
  return {root, statePath, options, setNow: (value: number) => { now = value; nowSource = () => now; },
    setNowSequence: (values: number[]) => { let index = 0;
      nowSource = () => values[Math.min(index++, values.length - 1)]!; },
    setMono: (value: number) => { mono = value; monotonicSequence = undefined; },
    setMonotonicSequence: (values: number[]) => { monotonicSequence = [...values]; monotonicIndex = 0; },
    deny: () => { approved = false; },
    allow: () => { approved = true; },
    setCertificateExpiryOffset: (seconds: number) => { certExpiryOffset = seconds; },
    expectConsent: (registration: string, value: Uint8Array) => {
      expectedRegistration = registration; expectedChallenge = Uint8Array.from(value);
    },
    changeAccount: (value: string) => { options.account = value; },
    pauseAtConsent: () => {
      let entered!: () => void, resume!: () => void;
      const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
      const wait = new Promise<void>(resolve => { resume = resolve; });
      consentBarrier = {entered, wait};
      return {entered: enteredPromise, resume: () => { consentBarrier = undefined; resume(); }};
    },
    duringConfirm: (action?: () => void) => { onConfirm = action; },
    confirmations: () => confirmations};
}
const request = (pairingChallenge: Uint8Array | undefined = challenge, registration = 'registration-1') => ({
  registration, runner: 'runner-1', browserFingerprint: Uint8Array.from(fingerprint),
  ...(pairingChallenge === undefined ? {} : {pairingChallenge: Uint8Array.from(pairingChallenge)}),
});

async function invitationRequest(f: ReturnType<typeof fixture>, provider: Awaited<ReturnType<typeof createLocalPairingProvider>>,
  value = request()) {
  if (!value.pairingChallenge) return value;
  const raw = JSON.parse(await provider.createInvitation(value.registration, value.runner)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(raw).sort(), ['pairing_challenge', 'runner_public_key', 'version']);
  assert.equal(raw.version, 1);
  assert.equal(typeof raw.runner_public_key, 'string');
  const pairingChallenge = decodeBase64url32(String(raw.pairing_challenge));
  f.expectConsent(value.registration, pairingChallenge);
  return {...value, pairingChallenge};
}

async function authorizeNew(f: ReturnType<typeof fixture>, provider: Awaited<ReturnType<typeof createLocalPairingProvider>>,
  value = request()) {
  return provider.authorize(await invitationRequest(f, provider, value));
}

const attestationRequest = (decision: LocalPairingDecision) => ({
  account: decision.account, registration: decision.registration, runner: decision.runner,
  browserFingerprint: Uint8Array.from(decision.browserFingerprint), approvalEnvelope: decision.approvalEnvelope,
  attemptNonce: Uint8Array.from({length: 32}, (_, i) => i + 17),
  runnerFingerprint: Uint8Array.from({length: 32}, (_, i) => 255 - i),
  offerSha256: new Uint8Array(32).fill(0x33), answerSha256: new Uint8Array(32).fill(0x44),
});

test('creates a private Ed25519 identity, persists first approval, and recovers it after restart', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const firstRequest = await invitationRequest(f, provider);
  const decision = await provider.authorize(firstRequest);
  assert.ok(decision);
  assert.equal(decision.mode, 'new');
  assert.equal(decision.operatorConfirmed, true);
  assert.deepEqual(decision.localChallenge, firstRequest.pairingChallenge);
  assert.ok(decision.approvalEnvelope);
  const envelope = parseSignedEnvelope(decision.approvalEnvelope);
  assert.equal(envelope.kind, 'pairing_approval_v1');
  assert.equal(await verifySignedEnvelope(envelope, decision.runnerPublicKey), true);
  const directoryInfo = lstatSync(path.dirname(f.statePath));
  const stateInfo = lstatSync(f.statePath);
  assert.equal(directoryInfo.mode & 0o777, 0o700);
  assert.equal(stateInfo.mode & 0o777, 0o600);
  const restarted = await createLocalPairingProvider(f.options);
  const approvedRequest = {registration: 'registration-1', runner: 'runner-1',
    browserFingerprint: Uint8Array.from(fingerprint)};
  assert.equal(await restarted.hasActiveApproval(approvedRequest), true);
  assert.equal(await restarted.hasActiveApproval({...approvedRequest, runner: 'other-runner'}), false);
  assert.equal(await restarted.hasActiveApproval({...approvedRequest, browserFingerprint: new Uint8Array(32)}), false);
  assert.equal(await restarted.authorize(firstRequest), null, 'a challenge from before restart cannot be replayed');
  const existing = await restarted.authorize({...request(), pairingChallenge: undefined});
  assert.ok(existing);
  assert.equal(existing.mode, 'existing');
  assert.deepEqual(existing.runnerPublicKey, decision.runnerPublicKey);
  assert.equal(await verifySignedEnvelope(parseSignedEnvelope(existing.approvalEnvelope), existing.runnerPublicKey), true);
  assert.equal(f.confirmations(), 1);
  f.setNow(1_800_000_000 + 8 * 86400);
  assert.equal(await restarted.hasActiveApproval(approvedRequest), false, 'expired approval cannot be preloaded');
});

test('local invitation encodes only the persistent key and a tuple-bound five-minute challenge', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const payload = JSON.parse(await provider.createInvitation('registration-1', 'runner-1')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload).sort(), ['pairing_challenge', 'runner_public_key', 'version']);
  assert.equal(payload.version, 1);
  assert.deepEqual(decodeBase64url32(String(payload.pairing_challenge)).length, 32);
  const challengeBytes = decodeBase64url32(String(payload.pairing_challenge));
  assert.equal(Buffer.from(challengeBytes).toString('base64url'), payload.pairing_challenge);
  const wrongTuple = {...request(challengeBytes, 'other-registration'), runner: 'runner-1'};
  assert.equal(await provider.authorize(wrongTuple), null);
  assert.equal(await provider.authorize(request(challengeBytes)), null, 'tuple mismatch consumes this invitation');
  assert.equal(f.confirmations(), 0);

  const expiredPayload = JSON.parse(await provider.createInvitation('registration-1', 'runner-1')) as Record<string, unknown>;
  const expiredChallenge = decodeBase64url32(String(expiredPayload.pairing_challenge));
  f.setMono(10_000 + 5 * 60_000);
  assert.equal(await provider.authorize(request(expiredChallenge)), null, 'challenge expires on monotonic time');
  assert.equal(f.confirmations(), 0);

  const validPayload = JSON.parse(await provider.createInvitation('registration-1', 'runner-1')) as Record<string, unknown>;
  const validChallenge = decodeBase64url32(String(validPayload.pairing_challenge));
  f.expectConsent('registration-1', validChallenge);
  const decision = await provider.authorize(request(validChallenge));
  assert.ok(decision);
  assert.deepEqual(decision.runnerPublicKey, decodeBase64url32(String(validPayload.runner_public_key)));
});

test('pending local invitations have a fixed small bound', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  for (let i = 0; i < 32; i++) await provider.createInvitation(`registration-${i}`, 'runner-1');
  await assert.rejects(provider.createInvitation('registration-overflow', 'runner-1'),
    /pairing_local_approval_invalid/);
});

test('rejects state directories with attacker-writable ancestors', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const writable = path.join(f.root, 'writable');
  mkdirSync(writable);
  chmodSync(writable, 0o777);
  await assert.rejects(createLocalPairingProvider({...f.options,
    statePath: path.join(writable, 'private', 'provider.json')}));
});

test('rejects persisted state owned by another user when running privileged', async t => {
  if (typeof process.geteuid !== 'function' || process.geteuid() !== 0) {
    t.skip('requires a privileged test process to create a foreign-owned state file');
    return;
  }
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  await createLocalPairingProvider(f.options);
  chownSync(f.statePath, 12345, 12345);
  await assert.rejects(createLocalPairingProvider(f.options));
});

test('approval parsing preserves leading BOM bytes and Buffer slice offsets', () => {
  const approval = {runnerPublicKey: new Uint8Array(32).fill(7), account: '\uFEFFaccount',
    registration: 'registration', runner: 'runner', browserFingerprint: new Uint8Array(32).fill(8),
    pairingChallenge: new Uint8Array(32).fill(9), issued: 1_800_000_000, expiry: 1_800_000_100};
  const encoded = encodeApprovalInput(approval);
  const padded = Buffer.alloc(encoded.length + 32, 0xaa);
  Buffer.from(encoded).copy(padded, 16);
  const sliced = padded.subarray(16, 16 + encoded.length);
  const parsed = parseApprovalInput(sliced);
  assert.equal(parsed.account, '\uFEFFaccount');
  assert.equal(parsed.issued, approval.issued);
  assert.equal(parsed.expiry, approval.expiry);
});

test('authorization snapshots caller-owned fingerprint and challenge before awaiting consent', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const callerRequest = await invitationRequest(f, provider);
  const issuedChallenge = Uint8Array.from(callerRequest.pairingChallenge!);
  const barrier = f.pauseAtConsent();
  const pending = provider.authorize(callerRequest);
  await barrier.entered;
  callerRequest.browserFingerprint.fill(0);
  callerRequest.pairingChallenge!.fill(0);
  barrier.resume();
  const decision = await pending;
  assert.ok(decision);
  const envelope = parseSignedEnvelope(decision.approvalEnvelope);
  assert.equal(envelope.kind, 'pairing_approval_v1');
  assert.deepEqual(envelope.approval.browserFingerprint, fingerprint);
  assert.deepEqual(envelope.approval.pairingChallenge, issuedChallenge);
  const stored = JSON.parse(readFileSync(f.statePath, 'utf8')) as {consumedChallenges: string[]};
  assert.deepEqual(stored.consumedChallenges, [Buffer.from(issuedChallenge).toString('hex')]);
});

test('consent, persisted approval, and decisions retain the account captured at provider creation', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  f.duringConfirm(() => f.changeAccount('caller-mutated-account'));
  const decision = await authorizeNew(f, provider);
  assert.ok(decision);
  assert.equal(decision.account, 'local-account');
  const approval = parseSignedEnvelope(decision.approvalEnvelope);
  assert.equal(approval.kind, 'pairing_approval_v1');
  assert.equal(approval.approval.account, 'local-account');
  const state = JSON.parse(readFileSync(f.statePath, 'utf8')) as {approvals: Array<{account: string}>};
  assert.equal(state.approvals[0]?.account, 'local-account');
  assert.equal(await verifySignedEnvelope(approval, decision.runnerPublicKey), true);
  const follow = await provider.authorize({...request(), pairingChallenge: undefined});
  assert.ok(follow);
  assert.equal(follow.account, 'local-account');
  assert.equal(f.confirmations(), 1);
});

test('expired approvals renew only after a new challenge and fresh operator consent', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const first = await authorizeNew(f, provider);
  assert.ok(first);
  const original = parseSignedEnvelope(first.approvalEnvelope);
  assert.equal(original.kind, 'pairing_approval_v1');
  f.setNow(original.approval.expiry + 1);
  assert.equal(await provider.authorize({...request(), pairingChallenge: undefined}), null);
  assert.equal(f.confirmations(), 1, 'expiry alone does not silently renew');
  await assert.rejects(first.attest(attestationRequest(first)));

  const renewalChallenge = new Uint8Array(32).fill(0x5a);
  const lockPath = `${f.statePath}.lock`;
  writeFileSync(lockPath, JSON.stringify({pid: 2_147_483_647, nonce: 'crashed-renewal'}), {mode: 0o600});
  const blockedRequest = await invitationRequest(f, provider, request(renewalChallenge));
  assert.equal(await provider.authorize(blockedRequest), null, 'a stale lock remains fail-closed');
  assert.ok(lstatSync(lockPath).isFile());
  rmSync(lockPath);

  const renewed = await authorizeNew(f, provider, request(renewalChallenge));
  assert.ok(renewed);
  assert.equal(renewed.mode, 'new');
  assert.equal(renewed.operatorConfirmed, true);
  assert.notEqual(renewed.approvalEnvelope, first.approvalEnvelope);
  const renewedApproval = parseSignedEnvelope(renewed.approvalEnvelope);
  assert.equal(renewedApproval.kind, 'pairing_approval_v1');
  assert.ok(renewedApproval.approval.expiry > original.approval.expiry);
  const stored = JSON.parse(readFileSync(f.statePath, 'utf8')) as {
    approvals: unknown[]; consumedChallenges: string[]};
  assert.equal(stored.approvals.length, 1, 'renewal replaces the expired tuple record');
  assert.equal(stored.consumedChallenges.length, 2);
  await assert.rejects(first.attest(attestationRequest(first)), 'old decision cannot attest after renewal');
  assert.equal(parseSignedEnvelope(await renewed.attest(attestationRequest(renewed))).kind, 'pairing_attestation_v1');
  assert.equal(f.confirmations(), 3, 'each renewal attempt passes through explicit consent');
});

test('attestation signing is typed, approval-bound, registration-bound, and expires with its approval', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const first = await authorizeNew(f, provider);
  assert.ok(first);
  assert.equal('sign' in first, false);
  const input = attestationRequest(first);
  const raw = await first.attest(input);
  const signed = parseSignedEnvelope(raw);
  assert.equal(signed.kind, 'pairing_attestation_v1');
  assert.equal(await verifySignedEnvelope(signed, first.runnerPublicKey), true);
  const approval = parseSignedEnvelope(first.approvalEnvelope);
  assert.equal(approval.kind, 'pairing_approval_v1');
  assert.deepEqual(signed.attestation.approvalInputSha256, await sha256Bytes(approval.input));
  assert.deepEqual(signed.attestation.browserFingerprint, approval.approval.browserFingerprint);

  const secondChallenge = new Uint8Array(32).fill(0x6b);
  const second = await authorizeNew(f, provider, request(secondChallenge, 'registration-2'));
  assert.ok(second);
  await assert.rejects(first.attest({...input, registration: second.registration,
    approvalEnvelope: second.approvalEnvelope}), /pairing_local_approval_invalid/);
  await assert.rejects(first.attest({...input, approvalEnvelope: second.approvalEnvelope}),
    /pairing_local_approval_invalid/);

  f.setNowSequence([approval.approval.expiry - 1, approval.approval.expiry]);
  await assert.rejects(first.attest(input), /pairing_local_approval_invalid/);
});

test('denial and expired invitation consume no approval and require a fresh invitation', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  f.deny();
  const deniedRequest = await invitationRequest(f, provider);
  assert.equal(await provider.authorize(deniedRequest), null);
  assert.equal(await provider.authorize(deniedRequest), null, 'a denied invitation is one-use');
  f.allow();
  f.duringConfirm(() => f.setMono(10_000 + 5 * 60_000));
  const expiredRequest = await invitationRequest(f, provider);
  const expiredConsent = await provider.authorize(expiredRequest);
  assert.equal(expiredConsent, null);
  f.setMono(10_000 + 5 * 60_000);
  f.duringConfirm();
  f.allow();
  const retry = await authorizeNew(f, provider);
  assert.ok(retry);
  assert.equal(retry.mode, 'new');
});

test('a denied invitation is not recoverable by recreating the provider', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const original = await createLocalPairingProvider(f.options);
  const deniedRequest = await invitationRequest(f, original);
  f.deny();
  assert.equal(await original.authorize(deniedRequest), null);
  const restarted = await createLocalPairingProvider(f.options);
  f.allow();
  assert.equal(await restarted.authorize(deniedRequest), null);
  assert.equal(f.confirmations(), 1, 'restarted process has no authority for the old invitation');
});

test('concurrent first starts use the identity that won create-if-absent', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const [first, second] = await Promise.all([
    createLocalPairingProvider(f.options), createLocalPairingProvider(f.options),
  ]);
  const decision = await authorizeNew(f, first);
  assert.ok(decision);
  const recovered = await second.authorize({...request(), pairingChallenge: undefined});
  assert.ok(recovered);
  assert.deepEqual(recovered.runnerPublicKey, decision.runnerPublicKey);
});

test('an invitation is accepted only by the provider instance that issued it', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const first = await createLocalPairingProvider(f.options);
  const second = await createLocalPairingProvider(f.options);
  const issued = await invitationRequest(f, first);
  const results = await Promise.all([first.authorize(issued), second.authorize(issued)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(f.confirmations(), 1);
  const restarted = await createLocalPairingProvider(f.options);
  assert.equal(await restarted.authorize(issued), null);
});

test('a crashed-owner lock fails closed until an operator removes it', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const lockPath = `${f.statePath}.lock`;
  writeFileSync(lockPath, JSON.stringify({pid: 2_147_483_647, nonce: 'dead-owner'}), {mode: 0o600});
  const blockedRequest = await invitationRequest(f, provider);
  assert.equal(await provider.authorize(blockedRequest), null);
  assert.ok(lstatSync(lockPath).isFile());
  rmSync(lockPath);
  const decision = await authorizeNew(f, provider);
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
    assert.equal(await authorizeNew(f, provider), null);
    assert.equal(child.exitCode, null);
    assert.ok(lstatSync(lockPath).isFile());
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      child.kill('SIGTERM');
      await exited;
    }
  }
});

test('expired existing approvals and changed fingerprints fail closed', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const first = await authorizeNew(f, provider);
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
  const decision = await authorizeNew(f, provider);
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
  await assert.rejects(authorizeNew(f, provider), /pairing_local_approval_invalid/);
  chmodSync(f.statePath, 0o600);
  const state = JSON.parse(readFileSync(f.statePath, 'utf8')) as {privateKeyPkcs8: string};
  state.privateKeyPkcs8 = Buffer.alloc(Buffer.from(state.privateKeyPkcs8, 'base64').length, 7).toString('base64');
  writeFileSync(f.statePath, JSON.stringify({...state, schema: 1, approvals: [], consumedChallenges: []}), {mode: 0o600});
  await assert.rejects(authorizeNew(f, provider), /pairing_local_approval_invalid/);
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
  await assert.rejects(authorizeNew(f, provider), /pairing_local_approval_invalid/);
  assert.equal(f.confirmations(), 0, 'capacity exhaustion must be known before operator consent');
  const after = JSON.parse(readFileSync(f.statePath, 'utf8')) as {consumedChallenges: string[]};
  assert.equal(after.consumedChallenges.length, 1800);
  assert.ok(after.consumedChallenges.every(value => value === 'ab'.repeat(32)));
});

test('invalid UTF-16 labels are rejected before operator consent', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  await assert.rejects(provider.authorize({...request(), registration: '\ud800'}), /pairing_local_approval_invalid/);
  assert.equal(f.confirmations(), 0);
});

test('approval time and peer certificate expiry are revalidated after confirmation', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  f.duringConfirm(() => f.setNow(1_800_000_000 + 7 * 86400));
  assert.equal(await authorizeNew(f, provider), null);
  f.setNow(1_800_000_000);
  f.duringConfirm(() => f.setCertificateExpiryOffset(0));
  assert.equal(await authorizeNew(f, provider), null);
  f.setCertificateExpiryOffset(30 * 86400);
  f.duringConfirm();
  const allowed = await authorizeNew(f, provider);
  assert.ok(allowed);
});

test('invitation expiry is rechecked after lock delay and before the durable rename', async t => {
  for (const sequence of [
    [309_000, 309_000, 309_000, 311_000],
    [309_000, 309_000, 309_000, 309_000, 309_000, 309_000, 311_000],
  ]) {
    const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
    const provider = await createLocalPairingProvider(f.options);
    const authorized = await invitationRequest(f, provider);
    // The invitation expires at 310_000 ms. These samples simulate waiting at
    // the lock and temporary-file durability boundaries after consent returns.
    f.setMonotonicSequence(sequence);
    assert.equal(await provider.authorize(authorized), null);
    const saved = JSON.parse(readFileSync(f.statePath, 'utf8')) as {
      approvals: unknown[]; consumedChallenges: string[]};
    assert.equal(saved.approvals.length, 0);
    assert.equal(saved.consumedChallenges.length, 0);
  }
});

test('clock rollback during consent keeps the new approval within seven days and usable', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  f.duringConfirm(() => f.setNow(1_800_000_000 - 1));
  const decision = await authorizeNew(f, provider);
  assert.ok(decision);
  const signed = parseSignedEnvelope(decision.approvalEnvelope);
  assert.equal(signed.kind, 'pairing_approval_v1');
  assert.equal(signed.approval.expiry - signed.approval.issued, 7 * 86400);
  assert.equal(await verifySignedEnvelope(signed, decision.runnerPublicKey), true);
  assert.equal(parseSignedEnvelope(await decision.attest(attestationRequest(decision))).kind,
    'pairing_attestation_v1');
});

test('renewal correlation reads the exact expired association without granting access', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const first = await authorizeNew(f, provider);
  assert.ok(first && provider.matchesExpiredApproval);
  const {createHash} = await import('node:crypto');
  const digest = createHash('sha256').update(first.approvalEnvelope).digest('base64url');
  const {registration, runner, browserFingerprint} = request();
  const match = provider.matchesExpiredApproval;
  const before = readFileSync(f.statePath);
  assert.equal(await match(registration, runner, digest), false);
  const original = parseSignedEnvelope(first.approvalEnvelope);
  assert.equal(original.kind, 'pairing_approval_v1');
  f.setNow(original.approval.expiry);
  assert.equal(await match(registration, runner, digest), true);
  const {renewalAttempt} = await import('../backend/readonly-runner/renewal-attempt.ts');
  const id = 'A'.repeat(43);
  const attempt = renewalAttempt(provider, {id, registration, runner,
    deadlineMs: performance.now() + 60_000, signal: new AbortController().signal});
  const challengeReply = await attempt.begin(Buffer.from(JSON.stringify({
    kind: 'browser_renewal_request_v1', id, approval_sha256: digest})));
  assert.ok(challengeReply);
  const confirmation = await attempt.takeForConfirmation(id, challengeReply.pairing_challenge, browserFingerprint);
  assert.ok(confirmation);
  assert.equal(await confirmation.confirm(async () => true), true);
  assert.equal(await match(registration, runner, digest), true);
  assert.equal(await match(registration, runner, digest, browserFingerprint), true);
  assert.equal(await match(registration, runner, digest, new Uint8Array(32)), false);
  assert.equal(await match(registration, runner, 'A'.repeat(43)), false);
  assert.equal(await match('other', runner, digest), false);
  assert.equal(await match(registration, 'other', digest), false);
  assert.equal(await provider.hasActiveApproval(request()), false);
  f.setCertificateExpiryOffset(0);
  assert.equal(await match(registration, runner, digest), false);
  assert.deepEqual(readFileSync(f.statePath), before);
  assert.equal(f.confirmations(), 1);
});

test('negotiated renewal signs only after fresh local consent within the same attempt', async t => {
  for (const mode of ['abort', 'timeout', 'deny', 'different-browser', 'accept']) {
    const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
    const provider = await createLocalPairingProvider(f.options);
    const first = await authorizeNew(f, provider);
    assert.ok(first && provider.negotiatedRenewal);
    const original = parseSignedEnvelope(first.approvalEnvelope);
    assert.equal(original.kind, 'pairing_approval_v1');
    f.setNow(original.approval.expiry);
    const before = readFileSync(f.statePath);
    const {createHash} = await import('node:crypto');
    const digest = createHash('sha256').update(first.approvalEnvelope).digest('base64url');
    const {registration, runner} = request();
    const id = 'B'.repeat(43);
    const controller = new AbortController();
    const flow = provider.negotiatedRenewal({registration, runner, id, deadlineMs: 120_000, signal: controller.signal});
    const reply = await flow.begin(Buffer.from(JSON.stringify({kind: 'browser_renewal_request_v1',
      id, approval_sha256: digest})));
    assert.ok(reply);
    const bytes = decodeBase64url32(reply.pairing_challenge);
    f.expectConsent(registration, bytes);
    if (mode === 'abort') f.duringConfirm(() => controller.abort());
    if (mode === 'timeout') f.duringConfirm(() => f.setMono(70_000));
    if (mode === 'deny') f.deny();
    const result = await flow.confirmAnswer(id, reply.pairing_challenge,
      mode === 'different-browser' ? new Uint8Array(32) : fingerprint);
    assert.equal(await flow.confirmAnswer(id, reply.pairing_challenge, fingerprint), null);
    assert.equal(f.confirmations(), mode === 'different-browser' ? 1 : 2);
    if (mode !== 'accept') {
      assert.equal(result, null);
      assert.deepEqual(readFileSync(f.statePath), before);
      continue;
    }
    assert.ok(result?.operatorConfirmed);
    const signed = parseSignedEnvelope(result.approvalEnvelope);
    assert.equal(signed.kind, 'pairing_approval_v1');
    assert.ok(await verifySignedEnvelope(signed, first.runnerPublicKey));
    assert.deepEqual(signed.approval.browserFingerprint, fingerprint);
    assert.deepEqual(signed.approval.pairingChallenge, bytes);
    assert.equal(signed.approval.expiry, original.approval.expiry + 7 * 86400);
  }
});

test('closure and deadline release the provider even when the operator never answers', {timeout: 5000}, async t => {
  for (const mode of ['abort', 'deadline']) {
    const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
    let cancellation: AbortSignal | undefined;
    const provider = await createLocalPairingProvider({...f.options, confirm: (request, signal) => {
      cancellation = signal;
      return f.options.confirm(request);
    }});
    const first = await authorizeNew(f, provider);
    assert.ok(first && provider.negotiatedRenewal);
    const original = parseSignedEnvelope(first.approvalEnvelope);
    assert.equal(original.kind, 'pairing_approval_v1');
    f.setNow(original.approval.expiry);
    const before = readFileSync(f.statePath);
    const {createHash} = await import('node:crypto');
    const digest = createHash('sha256').update(first.approvalEnvelope).digest('base64url');
    const {registration, runner} = request();
    const id = 'C'.repeat(43);
    const controller = new AbortController();
    const flow = provider.negotiatedRenewal({registration, runner, id, deadlineMs: mode === 'abort' ? 100_000 : 10_050,
      signal: controller.signal});
    const reply = await flow.begin(Buffer.from(JSON.stringify({kind: 'browser_renewal_request_v1',
      id, approval_sha256: digest})));
    assert.ok(reply);
    f.expectConsent(registration, decodeBase64url32(reply.pairing_challenge));
    const paused = f.pauseAtConsent();
    const answer = flow.confirmAnswer(id, reply.pairing_challenge, fingerprint);
    await paused.entered;
    const queued = provider.hasActiveApproval(request());
    if (mode === 'abort') controller.abort();
    assert.equal(await answer, null);
    assert.equal(cancellation?.aborted, true);
    assert.equal(await queued, false);
    paused.resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(readFileSync(f.statePath), before);
  }
});

for (const mode of ['unobserved', 'live', 'legacy'] as const)
test(`renewal after restart requires live certificate evidence (${mode})`, async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const first = await authorizeNew(f, await createLocalPairingProvider(f.options));
  assert.ok(first);
  const original = parseSignedEnvelope(first.approvalEnvelope);
  assert.equal(original.kind, 'pairing_approval_v1');
  f.setNow(original.approval.expiry);
  const {createHash} = await import('node:crypto');
  const digest = createHash('sha256').update(first.approvalEnvelope).digest('base64url');
  const {registration, runner} = request();
  const id = 'B'.repeat(43);
  if (mode === 'legacy') {
    const saved = JSON.parse(readFileSync(f.statePath, 'utf8')) as {approvals: Array<{observedExpiryMs?: number}>};
    assert.equal(saved.approvals[0]!.observedExpiryMs, first.browserCertificateExpiresMs);
    delete saved.approvals[0]!.observedExpiryMs;
    writeFileSync(f.statePath, JSON.stringify(saved));
  }
  const before = readFileSync(f.statePath);
  let liveExpiry = Number.NaN;
  const restarted = await createLocalPairingProvider({...f.options, browserCertificateExpiresMs: () => liveExpiry});
  const flow = restarted.negotiatedRenewal!({registration, runner, id, deadlineMs: 120_000,
    signal: new AbortController().signal});
  const reply = await flow.begin(Buffer.from(JSON.stringify({kind: 'browser_renewal_request_v1',
    id, approval_sha256: digest})));
  if (mode === 'legacy') {
    assert.equal(reply, null);
    assert.equal(f.confirmations(), 1);
    assert.deepEqual(readFileSync(f.statePath), before);
    return;
  }
  assert.ok(reply);
  if (mode === 'live') {
    assert.equal(f.confirmations(), 1);
    assert.deepEqual(readFileSync(f.statePath), before);
    liveExpiry = first.browserCertificateExpiresMs;
    f.expectConsent(registration, decodeBase64url32(reply.pairing_challenge));
    const renewed = await flow.confirmAnswer(id, reply.pairing_challenge, fingerprint);
    assert.ok(renewed?.operatorConfirmed);
    assert.equal(f.confirmations(), 2);
    assert.ok(await verifySignedEnvelope(parseSignedEnvelope(renewed.approvalEnvelope), first.runnerPublicKey));
    const reopened = await createLocalPairingProvider({...f.options, browserCertificateExpiresMs: () => liveExpiry});
    assert.equal(await reopened.hasActiveApproval(request()), true);
    assert.equal(await reopened.matchesExpiredApproval!(registration, runner, digest), false);
    return;
  }
  assert.equal(await flow.confirmAnswer(id, reply.pairing_challenge, fingerprint), null);
  assert.equal(await restarted.hasActiveApproval(request()), false);
  assert.equal(f.confirmations(), 1);
  assert.deepEqual(readFileSync(f.statePath), before);
  f.setNow(Math.ceil(first.browserCertificateExpiresMs / 1000));
  assert.equal(await restarted.matchesExpiredApproval!(registration, runner, digest), false);
});

test('declining before transport retires only the displayed invitation', async t => {
  const {ManagedV1ConsentGate, UnapprovedPrompt} = await import('../backend/readonly-runner/managed-v1-consent.ts');
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  const declined = await invitationRequest(f, provider);
  const other = await invitationRequest(f, provider);
  const terminal = {closed: false, confirm: async (_: unknown, shown: () => void) => {
    shown();
    return false;
  }} as unknown as import('../backend/readonly-runner/managed-v1-console.ts').ManagedV1Console;
  const gate = new ManagedV1ConsentGate(terminal, new AbortController().signal);
  const attempt = {...declined, pairingChallenge: declined.pairingChallenge!, account: f.options.account,
    selection: 'first', answerSdp: 'fixture', attemptNonce: new Uint8Array(32)};
  await assert.rejects(gate.approveBeforeTransport(attempt, provider.discardInvitation), UnapprovedPrompt);
  await assert.rejects(gate.approveBeforeTransport(attempt, provider.discardInvitation),
    error => error instanceof Error && !(error instanceof UnapprovedPrompt) && error.message === 'pairing_denied');
  assert.equal(await provider.authorize(declined), null);
  assert.equal(f.confirmations(), 0);
  assert.ok(await provider.authorize(other));
  assert.equal(f.confirmations(), 1);
});

test('a conflicting live browser approval retires only the scoped invitation before consent', async t => {
  const {ManagedV1ConsentGate, UnapprovedPrompt} = await import('../backend/readonly-runner/managed-v1-consent.ts');
  const {serveConnections} = await import('../backend/readonly-runner/runner-credential.ts');
  const {managedDiagnosticCode} = await import('../backend/readonly-runner/managed-diagnostic.ts');
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const provider = await createLocalPairingProvider(f.options);
  assert.ok(await authorizeNew(f, provider));
  const before = readFileSync(f.statePath);
  const local = await invitationRequest(f, provider);
  const other = await invitationRequest(f, provider, request(challenge, 'other-registration'));
  const attempt = {...local, browserFingerprint: new Uint8Array(32).fill(99),
    pairingChallenge: local.pairingChallenge!, account: f.options.account,
    selection: 'first', answerSdp: 'fixture', attemptNonce: new Uint8Array(32)};
  assert.equal(await provider.retireConflictingInvitation(local), false);
  assert.equal(await provider.retireConflictingInvitation({...attempt, runner: 'other-runner'}), false);
  await assert.rejects(provider.retireConflictingInvitation({...attempt,
    pairingChallenge: other.pairingChallenge!}), /pairing_denied/);
  const events: string[] = [];
  const terminal = {closed: false, confirm: () => assert.fail('unexpected approval prompt'),
    approvalConflict: () => events.push('notice')} as unknown as
    import('../backend/readonly-runner/managed-v1-console.ts').ManagedV1Console;
  const controller = new AbortController();
  const gate = new ManagedV1ConsentGate(terminal, controller.signal);
  const check = () => gate.approveBeforeTransport(attempt, provider.discardInvitation,
    provider.retireConflictingInvitation);
  let calls = 0;
  await serveConnections(true, controller.signal, async () => {
    if (++calls === 1) return check();
    events.push('listening');
    controller.abort();
  }, () => events.push('reset'), e => events.push(managedDiagnosticCode(e)));
  assert.deepEqual(events, ['notice', 'approval_conflict', 'reset', 'listening']);
  await assert.rejects(provider.retireConflictingInvitation(attempt),
    e => e instanceof Error && !(e instanceof UnapprovedPrompt) && e.message === 'pairing_denied');
  assert.equal(await provider.discardInvitation!(local.pairingChallenge!), false);
  assert.equal(await provider.discardInvitation!(other.pairingChallenge!), true);
  assert.equal(await provider.authorize(attempt), null);
  assert.equal(await provider.hasActiveApproval(local), true);
  assert.equal(f.confirmations(), 1);
  assert.deepEqual(readFileSync(f.statePath), before);
  f.setNow(1_800_000_000 + 8 * 86400);
  assert.equal(await provider.retireConflictingInvitation(attempt), false);
});

test('two independent registrations retain their own browser after restart', async t => {
  const f = fixture();
  t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const second = {...request(challenge, 'registration-2'), browserFingerprint: new Uint8Array(32).fill(99)};
  const first = request();
  const consented: string[] = [];
  const options = {...f.options, confirm: async (prompt: Parameters<typeof f.options.confirm>[0]) => {
    const expected = prompt.registration === first.registration ? first : second;
    assert.equal(prompt.registration, expected.registration);
    assert.deepEqual(prompt.browserFingerprint, expected.browserFingerprint);
    consented.push(prompt.registration);
    return true;
  }};
  const provider = await createLocalPairingProvider(options);
  for (const candidate of [first, second]) {
    const issued = await invitationRequest(f, provider, candidate);
    assert.equal(await provider.retireConflictingInvitation(issued), false);
    assert.ok(await provider.authorize(issued));
  }
  assert.deepEqual(consented, [first.registration, second.registration]);
  const restarted = await createLocalPairingProvider(options);
  for (const [own, other] of [[first, second], [second, first]] as const) {
    assert.equal(await restarted.hasActiveApproval(own), true);
    assert.equal(await restarted.hasActiveApproval({...own, browserFingerprint: other.browserFingerprint}), false);
  }
});

test('one owner approval covers two exact sessions across restart and cannot outlive pairing', async t => {
  const f = fixture(); t.after(() => rmSync(f.root, {recursive: true, force: true}));
  const first = await createLocalPairingProvider(f.options);
  const decision = await first.authorize(await invitationRequest(f, first));
  assert.ok(decision);
  const sessions = [{name: 'one', created: 1}, {name: 'two', created: 2}];
  const approval = await approvalDigest(decision.approvalEnvelope);
  const provider = await createLocalPairingProvider(f.options);
  const check = (session: typeof sessions[number], digest = approval, browserFingerprint = fingerprint,
    signal = new AbortController().signal) => ownerControlAllowed(provider, decision,
    {approval: digest, sessions}, {...session, browserFingerprint}, signal);
  for (const row of sessions) {
    const sent: string[] = [];
    let opened = 0;
    const channel = {readyState: 'open', bufferedAmount: 0,
      onmessage: null as ((event: {data: string | Buffer}) => void) | null,
      addEventListener() {}, removeEventListener() {}, close() {this.readyState = 'closed';},
      send(frame: string) {sent.push(JSON.parse(frame).t);}};
    const control = startManagedV1Interactive({channel, selected: row, browserFingerprint: fingerprint,
      socketPath: '/private/pty', signal: new AbortController().signal,
      confirm: (request, signal) => ownerControlAllowed(provider, decision, {approval, sessions}, request, signal),
      openWriter: async (_, session) => {
        assert.deepEqual(session, row);
        opened++;
        return {isOpen: () => true, close() {}, input: async () => true,
          resize: async (rows, cols) => ({accepted: true, rows, cols, owner: 'you' as const})};
      }});
    try {
      channel.onmessage!({data: JSON.stringify({v: 3, t: 'interactive_request', ...row})});
      for (let n = 0; !sent.length && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(sent, ['interactive_granted']);
      assert.equal(opened, 1);
    } finally { control.close(); }
  }
  assert.equal(await check({name: 'two', created: 1}), false);
  assert.equal(await check(sessions[0]!, 'A'.repeat(43)), false);
  assert.equal(await check(sessions[0]!, approval, new Uint8Array(32)), false);
  assert.equal(await check(sessions[0]!, approval, fingerprint, AbortSignal.abort()), false);
  const documents = (grant?: string, pin = fingerprint) =>
    ownerDocumentAuthority(provider, decision, {approval, sessions}, pin, grant);
  const live = new AbortController().signal;
  let listed = true;
  const policy = {approval, sessions, current: async () => listed};
  const dynamicRead = ownerDocumentAuthority(provider, decision, policy, fingerprint, approval);
  const control = () => ownerControlAllowed(provider, decision, policy,
    {...sessions[0]!, browserFingerprint: fingerprint}, live);
  assert.equal(await control(), true);
  assert.equal(await dynamicRead(sessions[0]!, live), approval);
  listed = false;
  assert.equal(await control(), false);
  assert.equal(await dynamicRead(sessions[0]!, live), null);
  const read = documents(approval);
  assert.equal(await documents()(sessions[0]!, live), null);
  assert.equal(await documents('A'.repeat(43))(sessions[0]!, live), null);
  assert.equal(await documents(approval, new Uint8Array(32))(sessions[0]!, live), null);
  assert.equal(await read(sessions[0]!, live), approval);
  assert.equal(await read({name: 'two', created: 1}, live), null);
  assert.equal(await read(sessions[1]!, AbortSignal.abort()), null);
  assert.equal(f.confirmations(), 1);
  f.setNow(1_800_000_000 + 8 * 86400);
  assert.equal(await check(sessions[1]!), false);
  assert.equal(await read(sessions[1]!, live), null);
});
