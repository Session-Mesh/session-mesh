// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as signBytes} from 'node:crypto';
import {constants, lstatSync, renameSync, unlinkSync} from 'node:fs';
import {chmod, link, lstat, mkdir, open, unlink} from 'node:fs/promises';
import path from 'node:path';
import {renewalAttempt, type RenewalPrompt, type Selection} from './renewal-attempt.ts';
import {approvalDigest} from '../../static/browser-renewal-v1.ts';
import {performance} from 'node:perf_hooks';
import {approvalActive, encodeApprovalInput, encodeAttestationInput, encodeSignedEnvelope, encodeBase64url32,
  equalBytes, validPairingLabel, parseSignedEnvelope, sha256Bytes, verifySignedEnvelope, type ApprovalInput,
  type AttestationInput} from
  '../../static/local-pairing-v1.ts';

const MAX_APPROVAL_SECONDS = 7 * 86400;
const MAX_CHALLENGE_AGE_MS = 5 * 60_000;
const MAX_STATE_BYTES = 256_000;
const MAX_APPROVALS = 32;
// Keep every consumed challenge permanently; stop pairing when this bounded journal fills.
const MAX_CONSUMED_CHALLENGES = 1800;
const MAX_PENDING_INVITATIONS = 32;
const INVITATION_LIFETIME_MS = 5 * 60_000;
const fail = (): never => { throw new Error('pairing_local_approval_invalid'); };

type StoredApproval = Readonly<{
  account: string; registration: string; runner: string; runnerPublicKey: string;
  browserFingerprint: string; approvalEnvelope: string; observedExpiryMs?: number;
}>;
type StoredState = Readonly<{
  schema: 1; privateKeyPkcs8: string; approvals: readonly StoredApproval[];
  consumedChallenges: readonly string[];
}>;
export type PairingConsentRequest = Readonly<{
  account: string; registration: string; runner: string; browserFingerprint: Uint8Array;
  pairingChallenge: Uint8Array; expiresAtSeconds: number;
}>;
export type PairingAttestationRequest = Readonly<{
  /** These values must come from the caller's local transport observation. This provider cannot
   * prove that a certificate, runner fingerprint, or SDP hash was actually observed on transport. */
  account: string; registration: string; runner: string; browserFingerprint: Uint8Array;
  approvalEnvelope: string; attemptNonce: Uint8Array; runnerFingerprint: Uint8Array;
  offerSha256: Uint8Array; answerSha256: Uint8Array;
}>;
export type LocalPairingAuthorizationRequest = Readonly<{
  registration: string; runner: string; browserFingerprint: Uint8Array; pairingChallenge?: Uint8Array;
}>;
export type LocalPairingDecision = Readonly<{
  mode: 'new' | 'existing'; account: string; registration: string; runner: string;
  runnerPublicKey: Uint8Array; browserFingerprint: Uint8Array; browserCertificateExpiresMs: number;
  approvalEnvelope: string; attest: (request: PairingAttestationRequest) => Promise<string>;
  operatorConfirmed?: true; localChallenge?: Uint8Array; challengeCreatedMonotonicMs?: number;
}>;
export type LocalPairingProvider = Readonly<{
  negotiatedRenewal?: (selection: Selection) => Readonly<{
    begin: ReturnType<typeof renewalAttempt>['begin'];
    confirmAnswer: (id: string, challenge: string, observed: Uint8Array) => Promise<LocalPairingDecision | null>;
  }>;
  /** Correlation only. Repeat with the observed fingerprint before requesting confirmation. */
  matchesExpiredApproval?: (registration: string, runner: string, digest: string,
    observedFingerprint?: Uint8Array) => Promise<boolean>;
  /** Locally disclose a short-lived first-pair invitation. Never send this payload to coordination. */
  createInvitation: (registration: string, runner: string) => Promise<string>;
  discardInvitation?: (challenge: Uint8Array) => Promise<boolean>;
  /** Read-only preflight for an existing exact approval before installing an answer SDP. */
  hasActiveApproval: (request: Readonly<{registration: string; runner: string;
    browserFingerprint: Uint8Array}>) => Promise<boolean>;
  authorize: (request: LocalPairingAuthorizationRequest) => Promise<LocalPairingDecision | null>;
}>;
type InvitationProvider = LocalPairingProvider & {
  retireConflictingInvitation: (request: LocalPairingAuthorizationRequest) => Promise<boolean>;
};
export type LocalPairingProviderOptions = Readonly<{
  /** Private state file. Every existing parent must be owned by this user or root and not writable
     by group/other (except root-owned sticky directories such as /tmp). */
  statePath: string;
  account: string;
  /** Must display the complete tuple and return true only after an operator action. */
  confirm: (request: PairingConsentRequest, cancel?: AbortSignal) => Promise<boolean>;
  /** Peer certificate expiry in epoch milliseconds, derived from the locally observed certificate. */
  browserCertificateExpiresMs: (request: Readonly<{registration: string; runner: string;
    browserFingerprint: Uint8Array}>) => number;
  nowSeconds?: () => number;
  monotonicNowMs?: () => number;
}>;
type DecisionScope = Readonly<{account: string; registration: string; runner: string;
  runnerPublicKey: Uint8Array; browserFingerprint: Uint8Array; approvalEnvelope: string}>;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const validateLabel = validPairingLabel;

function snapshotAuthorizationRequest(request: LocalPairingAuthorizationRequest): LocalPairingAuthorizationRequest {
  if (!request || typeof request !== 'object') return fail();
  return Object.freeze({registration: request.registration, runner: request.runner,
    browserFingerprint: request.browserFingerprint instanceof Uint8Array ? Uint8Array.from(request.browserFingerprint) :
      request.browserFingerprint,
    ...(request.pairingChallenge === undefined ? {} : {pairingChallenge:
      request.pairingChallenge instanceof Uint8Array ? Uint8Array.from(request.pairingChallenge) : request.pairingChallenge})});
}

function certificateExpiry(options: LocalPairingProviderOptions, request: LocalPairingAuthorizationRequest): number {
  return options.browserCertificateExpiresMs(Object.freeze({registration: request.registration, runner: request.runner,
    browserFingerprint: request.browserFingerprint instanceof Uint8Array ? Uint8Array.from(request.browserFingerprint) :
      request.browserFingerprint}));
}

async function attestForDecision(statePath: string, identityPkcs8: string, options: LocalPairingProviderOptions,
  nowSeconds: () => number, scope: DecisionScope, request: PairingAttestationRequest): Promise<string> {
  if (!request || typeof request !== 'object' ||
      ![request.attemptNonce, request.runnerFingerprint, request.browserFingerprint,
        request.offerSha256, request.answerSha256].every(value => value instanceof Uint8Array && value.length === 32))
    return fail();
  const attestationRequest: PairingAttestationRequest = Object.freeze({...request,
    browserFingerprint: Uint8Array.from(request.browserFingerprint), attemptNonce: Uint8Array.from(request.attemptNonce),
    runnerFingerprint: Uint8Array.from(request.runnerFingerprint), offerSha256: Uint8Array.from(request.offerSha256),
    answerSha256: Uint8Array.from(request.answerSha256)});
  if (attestationRequest.account !== scope.account || attestationRequest.registration !== scope.registration ||
      attestationRequest.runner !== scope.runner || attestationRequest.approvalEnvelope !== scope.approvalEnvelope ||
      !equalBytes(attestationRequest.browserFingerprint, scope.browserFingerprint)) return fail();
  const state = await readState(statePath);
  if (!state || state.privateKeyPkcs8 !== identityPkcs8) return fail();
  const row = state.approvals.find(value => value.registration === scope.registration && value.runner === scope.runner);
  if (!row || row.account !== scope.account || row.runnerPublicKey !== Buffer.from(scope.runnerPublicKey).toString('hex') ||
      row.browserFingerprint !== hex(scope.browserFingerprint) || row.approvalEnvelope !== scope.approvalEnvelope) return fail();
  let envelope;
  try { envelope = parseSignedEnvelope(row.approvalEnvelope); } catch { return fail(); }
  if (envelope.kind !== 'pairing_approval_v1' || !await verifySignedEnvelope(envelope, scope.runnerPublicKey)) return fail();
  const approval = envelope.approval;
  if (approval.account !== scope.account || approval.registration !== scope.registration || approval.runner !== scope.runner ||
      !equalBytes(approval.runnerPublicKey, scope.runnerPublicKey) ||
      !equalBytes(approval.browserFingerprint, scope.browserFingerprint) ||
      !approvalActive(approval, nowSeconds(), certificateExpiry(options, {
        registration: scope.registration, runner: scope.runner, browserFingerprint: scope.browserFingerprint}))) return fail();
  const approvalInputSha256 = await sha256Bytes(envelope.input);
  // Hashing yields: a different provider instance may replace this approval. Hold the
  // state lock through the final read and synchronous signing operation.
  const lock = await acquireStateLock(statePath);
  if (!lock) return fail();
  try {
    const latest = await readState(statePath);
    const latestRow = latest?.approvals.find(value => value.registration === scope.registration && value.runner === scope.runner);
    if (!latest || latest.privateKeyPkcs8 !== identityPkcs8 || latestRow?.approvalEnvelope !== scope.approvalEnvelope) return fail();
    if (!approvalActive(approval, nowSeconds(), certificateExpiry(options, {
      registration: scope.registration, runner: scope.runner, browserFingerprint: scope.browserFingerprint}))) return fail();
    const input: AttestationInput = {approvalInputSha256,
      attemptNonce: attestationRequest.attemptNonce, runnerFingerprint: attestationRequest.runnerFingerprint,
      browserFingerprint: Uint8Array.from(approval.browserFingerprint), offerSha256: attestationRequest.offerSha256,
      answerSha256: attestationRequest.answerSha256};
    const encoded = encodeAttestationInput(input);
    const privateKey = createPrivateKey({key: Buffer.from(latest.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8'});
    return encodeSignedEnvelope('pairing_attestation_v1', encoded,
      Uint8Array.from(signBytes(null, Buffer.from(encoded), privateKey)));
  } finally { await releaseStateLock(lock); }
}

export async function verifyDirectoryChain(directory: string): Promise<void> {
  const uid = process.geteuid?.();
  let current = path.resolve(directory);
  for (;;) {
    let info;
    try { info = await lstat(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) return fail();
        current = parent;
        continue;
      }
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) return fail();
    const stickyRootDir = info.uid === 0 && (info.mode & 0o1000) !== 0;
    if ((uid !== undefined && info.uid !== uid && info.uid !== 0) ||
        ((info.mode & 0o022) !== 0 && !stickyRootDir)) return fail();
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await verifyDirectoryChain(directory);
  await mkdir(directory, {recursive: true, mode: 0o700});
  await verifyDirectoryChain(directory);
  const info = await lstat(directory);
  if ((info.mode & 0o077) !== 0) fail();
  await chmod(directory, 0o700);
}

async function readState(file: string): Promise<StoredState | undefined> {
  await verifyDirectoryChain(path.dirname(file));
  let info;
  try { info = await lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 ||
      (process.geteuid !== undefined && info.uid !== process.geteuid())) return fail();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || (opened.mode & 0o077) !== 0 ||
        (process.geteuid !== undefined && opened.uid !== process.geteuid()) ||
        opened.size < 2 || opened.size > MAX_STATE_BYTES) return fail();
    const bytes = Buffer.alloc(MAX_STATE_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const read = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (read.bytesRead === 0) break;
      bytesRead += read.bytesRead;
    }
    if (bytesRead > MAX_STATE_BYTES) return fail();
    let value: unknown;
    try {
      const source = new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, bytesRead));
      value = JSON.parse(source);
    } catch { return fail(); }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return fail();
    const state = value as Partial<StoredState>;
    if (state.schema !== 1 || typeof state.privateKeyPkcs8 !== 'string' ||
        !Array.isArray(state.approvals) || !Array.isArray(state.consumedChallenges) ||
        state.approvals.length > MAX_APPROVALS || state.consumedChallenges.length > MAX_CONSUMED_CHALLENGES) return fail();
    // Validate the private key before accepting any persisted authority.
    let privateKey;
    try { privateKey = createPrivateKey({key: Buffer.from(state.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8'}); }
    catch { return fail(); }
    if (privateKey.asymmetricKeyType !== 'ed25519') return fail();
    const approvals = state.approvals.map(item => {
      if (!item || typeof item !== 'object') return fail();
      const row = item as StoredApproval;
      if (![row.account, row.registration, row.runner].every(validateLabel) ||
          !/^(?:[0-9a-f]{2}){32}$/.test(row.runnerPublicKey) ||
          !/^(?:[0-9a-f]{2}){32}$/.test(row.browserFingerprint) ||
          (row.observedExpiryMs !== undefined && (!Number.isSafeInteger(row.observedExpiryMs) || row.observedExpiryMs <= 0)) ||
          typeof row.approvalEnvelope !== 'string' || Buffer.byteLength(row.approvalEnvelope) > 2048) return fail();
      return row;
    });
    const consumed = state.consumedChallenges.map(item => {
      if (typeof item !== 'string' || !/^[0-9a-f]{64}$/.test(item)) return fail();
      return item;
    });
    return {schema: 1, privateKeyPkcs8: state.privateKeyPkcs8, approvals, consumedChallenges: consumed};
  } finally { await handle.close(); }
}

async function writeState(file: string, state: StoredState, lock: StateLock,
  beforePublish: () => boolean, onPublished: () => void): Promise<boolean> {
  await verifyDirectoryChain(path.dirname(file));
  if (state.approvals.length > MAX_APPROVALS || state.consumedChallenges.length > MAX_CONSUMED_CHALLENGES) return fail();
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STATE_BYTES) return fail();
    await handle.writeFile(serialized, {encoding: 'utf8'});
    await handle.sync();
    await handle.close(); handle = undefined;
    const currentLock = lstatSync(lock.path);
    if (currentLock.dev !== lock.dev || currentLock.ino !== lock.ino) return fail();
    if (!beforePublish()) return false;
    // Keep ownership validation and the atomic replacement synchronous so an expired
    // lock owner cannot resume later and overwrite the newer owner's state.
    renameSync(temporary, file);
    onPublished();
    const directoryHandle = await open(directory, constants.O_RDONLY);
    try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    await chmod(file, 0o600);
    return true;
  } finally {
    if (handle) await handle.close();
    await unlink(temporary).catch(() => undefined);
  }
}

async function writeStateIfAbsent(file: string, state: StoredState): Promise<boolean> {
  const directory = path.dirname(file);
  await verifyDirectoryChain(directory);
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.init`);
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STATE_BYTES) return fail();
    await handle.writeFile(serialized, {encoding: 'utf8'});
    await handle.sync();
    await handle.close(); handle = undefined;
    try { await link(temporary, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    const directoryHandle = await open(directory, constants.O_RDONLY);
    try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    return true;
  } finally {
    if (handle) await handle.close();
    await unlink(temporary).catch(() => undefined);
  }
}

type StateLock = Readonly<{handle: Awaited<ReturnType<typeof open>>; path: string; dev: number; ino: number}>;
async function acquireStateLock(file: string): Promise<StateLock | undefined> {
  const lockPath = `${file}.lock`;
  try {
    const handle = await open(lockPath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({pid: process.pid, nonce: randomBytes(12).toString('hex')}));
      await handle.sync();
      const info = await handle.stat();
      return {handle, path: lockPath, dev: info.dev, ino: info.ino};
    } catch (error) {
      const owned = await handle.stat().catch(() => undefined);
      await handle.close();
      if (owned) {
        try {
          const current = lstatSync(lockPath);
          if (current.dev === owned.dev && current.ino === owned.ino) unlinkSync(lockPath);
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanupError;
        }
      }
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw error;
  }
}

async function releaseStateLock(lock: StateLock): Promise<void> {
  await lock.handle.close();
  let current;
  try { current = lstatSync(lock.path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (current.dev === lock.dev && current.ino === lock.ino) unlinkSync(lock.path);
}

/**
 * Create an opt-in local pairing provider. It does not expose a route or start transport.
 * A leftover state lock fails closed; after a crash, remove it only after confirming its owner exited.
 */
export async function createLocalPairingProvider(options: LocalPairingProviderOptions): Promise<InvitationProvider> {
  const account = options.account;
  if (!path.isAbsolute(options.statePath) || !validateLabel(account) ||
      typeof options.confirm !== 'function' || typeof options.browserCertificateExpiresMs !== 'function') return fail();
  // The account is part of the approval authority; later caller mutation cannot change this provider's identity.
  const statePath = path.resolve(options.statePath);
  await ensurePrivateDirectory(path.dirname(statePath));
  let state = await readState(statePath);
  if (!state) {
    const pair = generateKeyPairSync('ed25519');
    const privateKeyPkcs8 = pair.privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64');
    state = {schema: 1, privateKeyPkcs8, approvals: [], consumedChallenges: []};
    await writeStateIfAbsent(statePath, state);
    // Another process may have initialized first; always use the state that won the link.
    state = await readState(statePath);
    if (!state) return fail();
  }
  const identityPkcs8 = state.privateKeyPkcs8;
  const initialPrivateKey = createPrivateKey({key: Buffer.from(identityPkcs8, 'base64'), format: 'der', type: 'pkcs8'});
  const publicKey = createPublicKey(initialPrivateKey).export({format: 'der', type: 'spki'}).subarray(-32);
  let serialized: Promise<void> = Promise.resolve();
  const pendingInvitations = new Map<string, Readonly<{registration: string; runner: string;
    createdMonotonicMs: number; expiresMonotonicMs: number}>>();
  const exclusive = async <T>(action: () => Promise<T>): Promise<T> => {
    let release!: () => void;
    const prior = serialized;
    serialized = new Promise<void>(resolve => { release = resolve; });
    await prior;
    try { return await action(); } finally { release(); }
  };
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const monotonicNowMs = options.monotonicNowMs ?? (() => performance.now());
  const decisionFor = (mode: 'new' | 'existing', registration: string, runner: string,
    browserFingerprint: Uint8Array, browserCertificateExpiresMs: number, approvalEnvelope: string,
    extra: Pick<LocalPairingDecision, 'operatorConfirmed' | 'localChallenge' | 'challengeCreatedMonotonicMs'> = {}): LocalPairingDecision => {
    const scope: DecisionScope = Object.freeze({account, registration, runner,
      runnerPublicKey: Uint8Array.from(publicKey), browserFingerprint: Uint8Array.from(browserFingerprint), approvalEnvelope});
    return Object.freeze({mode, account: scope.account, registration, runner,
      runnerPublicKey: Uint8Array.from(scope.runnerPublicKey), browserFingerprint: Uint8Array.from(scope.browserFingerprint),
      browserCertificateExpiresMs, approvalEnvelope, ...extra,
      attest: async (attestationRequest: PairingAttestationRequest) => attestForDecision(
        statePath, identityPkcs8, options, nowSeconds, scope, attestationRequest)});
  };

  const matchesExpiredApproval = async (registration: string, runner: string, digest: string,
    observedFingerprint?: Uint8Array): Promise<boolean> => {
    if (!validateLabel(registration) || !validateLabel(runner) ||
        typeof digest !== 'string' || digest.length !== 43 ||
        (observedFingerprint !== undefined && (!(observedFingerprint instanceof Uint8Array) ||
          observedFingerprint.length !== 32))) return false;
    const observed = observedFingerprint && Uint8Array.from(observedFingerprint);
    return exclusive(async () => {
      const current = await readState(statePath);
      if (!current || current.privateKeyPkcs8 !== identityPkcs8) return false;
      const row = current.approvals.find(item => item.registration === registration && item.runner === runner);
      if (!row || row.account !== account || row.runnerPublicKey !== hex(publicKey)) return false;
      const envelope = parseSignedEnvelope(row.approvalEnvelope);
      if (envelope.kind !== 'pairing_approval_v1') return false;
      const record = envelope.approval;
      if (record.account !== account || record.registration !== registration || record.runner !== runner ||
          !equalBytes(record.runnerPublicKey, publicKey) || row.browserFingerprint !== hex(record.browserFingerprint) ||
          (observed && !equalBytes(record.browserFingerprint, observed)) ||
          !await verifySignedEnvelope(envelope, Uint8Array.from(publicKey)) ||
          await approvalDigest(row.approvalEnvelope) !== digest) return false;
      const liveExpiry = certificateExpiry(options, {registration, runner, browserFingerprint: record.browserFingerprint});
      // The challenge precedes the SDP answer and the new DTLS handshake. Only
      // correlation can use the previous observation. Confirmation always needs
      // the certificate observed on this connection, even after a restart.
      const expires = !observed && Number.isNaN(liveExpiry) && row.observedExpiryMs !== undefined
        ? row.observedExpiryMs : liveExpiry;
      const now = nowSeconds();
      return Number.isSafeInteger(now) && now >= record.expiry && now * 1000 < expires &&
        approvalActive(record, record.issued, expires);
    }).catch(() => false);
  };

  type Renewal = {digest: string; prompt: RenewalPrompt};
  const authorize = async (incoming: LocalPairingAuthorizationRequest, negotiated?: Renewal) => {
    // Copy caller-owned views before queuing or awaiting any I/O or consent callback.
    const request = snapshotAuthorizationRequest(incoming);
    return exclusive(async (): Promise<LocalPairingDecision | null> => {
      state = await readState(statePath);
      if (!state || state.privateKeyPkcs8 !== identityPkcs8) return fail();
      const privateKey = createPrivateKey({key: Buffer.from(state.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8'});
      const currentPublicKey = createPublicKey(privateKey).export({format: 'der', type: 'spki'}).subarray(-32);
      if (!equalBytes(currentPublicKey, publicKey)) return fail();
      if (!validateLabel(request.registration) || !validateLabel(request.runner) ||
          !(request.browserFingerprint instanceof Uint8Array) || request.browserFingerprint.length !== 32) return fail();
      const challengeBytes = request.pairingChallenge;
      if (challengeBytes !== undefined && (!(challengeBytes instanceof Uint8Array) || challengeBytes.length !== 32)) return null;
      let invitation: Readonly<{registration: string; runner: string; createdMonotonicMs: number;
        expiresMonotonicMs: number}> | undefined;
      if (challengeBytes) {
        const key = hex(challengeBytes);
        invitation = negotiated ? {registration: request.registration, runner: request.runner,
          createdMonotonicMs: negotiated.prompt.createdMonotonicMs,
          expiresMonotonicMs: negotiated.prompt.expiresMonotonicMs} : pendingInvitations.get(key);
        // Consume an issued challenge on its first authorization attempt, including denial.
        if (!negotiated) pendingInvitations.delete(key);
        const receivedMonotonicMs = monotonicNowMs();
        if (!invitation || invitation.registration !== request.registration || invitation.runner !== request.runner ||
            !Number.isFinite(receivedMonotonicMs) || receivedMonotonicMs < invitation.createdMonotonicMs ||
            receivedMonotonicMs >= invitation.expiresMonotonicMs) return null;
      }
      const fingerprint = hex(request.browserFingerprint);
      const index = state.approvals.findIndex(row => row.registration === request.registration && row.runner === request.runner);
      const existing = index >= 0 ? state.approvals[index] : undefined;
      if (negotiated && (!existing || existing.browserFingerprint !== fingerprint ||
          await approvalDigest(existing.approvalEnvelope) !== negotiated.digest || !negotiated.prompt.live())) return null;
      let renewal = false;
      let existingApproval: ApprovalInput | undefined;
      if (existing) {
        if (existing.account !== account || existing.runnerPublicKey !== Buffer.from(publicKey).toString('hex')) return null;
        let envelope;
        try { envelope = parseSignedEnvelope(existing.approvalEnvelope); } catch { return fail(); }
        if (envelope.kind !== 'pairing_approval_v1' || !await verifySignedEnvelope(envelope, Uint8Array.from(publicKey)))
          return fail();
        existingApproval = envelope.approval;
        if (existingApproval.account !== existing.account || existingApproval.registration !== request.registration ||
            existingApproval.runner !== request.runner || !equalBytes(existingApproval.runnerPublicKey, publicKey) ||
            !equalBytes(existingApproval.browserFingerprint, Uint8Array.from(Buffer.from(existing.browserFingerprint, 'hex'))))
          return fail();
        const certExpires = certificateExpiry(options, request);
        const fingerprintMatches = existing.browserFingerprint === fingerprint;
        if (fingerprintMatches && approvalActive(existingApproval, nowSeconds(), certExpires)) {
          if (challengeBytes) return null;
          return decisionFor('existing', existing.registration, existing.runner, request.browserFingerprint,
            certExpires, existing.approvalEnvelope);
        }
        // A still-live approval cannot be replaced implicitly, even after a certificate change.
        if (existingApproval.expiry > nowSeconds() || !challengeBytes) return null;
        renewal = true;
      } else if (!challengeBytes) return null;
      const challenge = hex(challengeBytes!);
      if (state.consumedChallenges.includes(challenge)) return null;
      if (state.consumedChallenges.length >= MAX_CONSUMED_CHALLENGES ||
          (!renewal && state.approvals.length >= MAX_APPROVALS)) return fail();
      const started = monotonicNowMs();
      const attemptFresh = (): boolean => {
        const current = monotonicNowMs();
        return Number.isFinite(current) && current >= started && current - started < MAX_CHALLENGE_AGE_MS;
      };
      const issued = nowSeconds();
      const certExpires = certificateExpiry(options, request);
      if (!Number.isSafeInteger(issued) || !Number.isFinite(started) || started < 0 ||
          !Number.isFinite(certExpires) || certExpires <= issued * 1000) return null;
      const expiry = Math.min(issued + MAX_APPROVAL_SECONDS, Math.floor(certExpires / 1000));
      if (expiry <= issued) return null;
      if (negotiated && (!renewal || !negotiated.prompt.live())) return null;
      const prompt = Object.freeze({account, registration: request.registration,
        runner: request.runner, browserFingerprint: Uint8Array.from(request.browserFingerprint),
        pairingChallenge: Uint8Array.from(challengeBytes!), expiresAtSeconds: expiry});
      const consent = negotiated ? await negotiated.prompt.confirm(signal => options.confirm(prompt, signal)) :
        await options.confirm(prompt);
      const ended = monotonicNowMs();
      if (consent !== true || !invitation || !Number.isFinite(ended) || ended < started ||
          ended < invitation.createdMonotonicMs || ended >= invitation.expiresMonotonicMs ||
          ended - invitation.createdMonotonicMs >= MAX_CHALLENGE_AGE_MS ||
          nowSeconds() >= expiry) return null;
      const lock = await acquireStateLock(statePath);
      if (!lock) return null;
      let published = false;
      try {
        const refreshed = await readState(statePath);
        if (!refreshed || refreshed.privateKeyPkcs8 !== identityPkcs8 || refreshed.consumedChallenges.includes(challenge)) return null;
        const currentIndex = refreshed.approvals.findIndex(row =>
          row.registration === request.registration && row.runner === request.runner);
        const currentExisting = currentIndex < 0 ? undefined : refreshed.approvals[currentIndex];
        if (renewal) {
          if (!existing || !existingApproval || !currentExisting ||
              currentExisting.approvalEnvelope !== existing.approvalEnvelope || existingApproval.expiry > nowSeconds()) return null;
        } else if (currentExisting) return null;
        const confirmedCertificateExpiry = certificateExpiry(options, request);
        const confirmedNow = nowSeconds();
        const confirmedExpiry = Math.min(expiry, confirmedNow + MAX_APPROVAL_SECONDS,
          Math.floor(confirmedCertificateExpiry / 1000));
        const invitationLive = () => {
          const current = monotonicNowMs();
          return (!negotiated || negotiated.prompt.live()) && Number.isFinite(current) && current >= invitation.createdMonotonicMs &&
            current < invitation.expiresMonotonicMs &&
            current - invitation.createdMonotonicMs < MAX_CHALLENGE_AGE_MS;
        };
        if (!Number.isSafeInteger(confirmedNow) || !Number.isFinite(confirmedCertificateExpiry) ||
            confirmedCertificateExpiry <= confirmedNow * 1000 || confirmedExpiry <= confirmedNow ||
            !attemptFresh() || !invitationLive()) return null;
        const approval: ApprovalInput = {runnerPublicKey: Uint8Array.from(publicKey), account,
          registration: request.registration, runner: request.runner,
          browserFingerprint: Uint8Array.from(request.browserFingerprint), pairingChallenge: Uint8Array.from(challengeBytes!),
          issued: confirmedNow, expiry: confirmedExpiry};
        const encoded = encodeApprovalInput(approval);
        const signature = signBytes(null, Buffer.from(encoded), privateKey);
        const approvalEnvelope = encodeSignedEnvelope('pairing_approval_v1', encoded, Uint8Array.from(signature));
        const row: StoredApproval = {account, registration: request.registration, runner: request.runner,
          runnerPublicKey: Buffer.from(publicKey).toString('hex'), browserFingerprint: fingerprint, approvalEnvelope,
          observedExpiryMs: Math.floor(confirmedCertificateExpiry)};
        if (refreshed.consumedChallenges.length >= MAX_CONSUMED_CHALLENGES ||
            (!renewal && refreshed.approvals.length >= MAX_APPROVALS)) return fail();
        const approvals = [...refreshed.approvals];
        if (renewal) approvals[currentIndex] = row;
        else approvals.push(row);
        const next: StoredState = {schema: 1, privateKeyPkcs8: refreshed.privateKeyPkcs8,
          approvals, consumedChallenges: [...refreshed.consumedChallenges, challenge]};
        const written = await writeState(statePath, next, lock,
          () => nowSeconds() < confirmedExpiry && attemptFresh() && invitationLive() &&
            certificateExpiry(options, request) >= confirmedExpiry * 1000,
          () => { published = true; });
        if (!written) return null;
        state = next;
        return decisionFor('new', request.registration, request.runner, request.browserFingerprint,
          confirmedCertificateExpiry, approvalEnvelope, {operatorConfirmed: true,
            localChallenge: Uint8Array.from(challengeBytes!), challengeCreatedMonotonicMs: invitation.createdMonotonicMs});
      } catch (error) {
        if (published) throw new Error('pairing_local_published_uncertain', {cause: error});
        throw error;
      } finally {
        try { await releaseStateLock(lock); }
        catch (error) { throw new Error(published ? 'pairing_local_published_uncertain' :
          'pairing_local_lock_release_uncertain', {cause: error}); }
      }
    });
  };
  const activeFingerprint = async (request: LocalPairingAuthorizationRequest) => {
    const current = await readState(statePath);
    if (!current || current.privateKeyPkcs8 !== identityPkcs8 ||
        !validateLabel(request.registration) || !validateLabel(request.runner) ||
        !(request.browserFingerprint instanceof Uint8Array) || request.browserFingerprint.length !== 32) return null;
    const row = current.approvals.find(item =>
      item.registration === request.registration && item.runner === request.runner);
    if (!row || row.account !== account || row.runnerPublicKey !== hex(publicKey)) return null;
    try {
      const envelope = parseSignedEnvelope(row.approvalEnvelope);
      const now = nowSeconds();
      if (envelope.kind === 'pairing_approval_v1' &&
          envelope.approval.account === account &&
          envelope.approval.registration === request.registration &&
          envelope.approval.runner === request.runner &&
          equalBytes(envelope.approval.runnerPublicKey, publicKey) &&
          hex(envelope.approval.browserFingerprint) === row.browserFingerprint &&
          envelope.approval.issued <= now && envelope.approval.expiry > now &&
          await verifySignedEnvelope(envelope, Uint8Array.from(publicKey))) return row.browserFingerprint;
    } catch { return null; }
    return null;
  };
  const provider: InvitationProvider = Object.freeze({matchesExpiredApproval, hasActiveApproval: incoming => {
    const request = snapshotAuthorizationRequest(incoming);
    return exclusive(async () => {
      const active = await activeFingerprint(request);
      return active !== null && active === hex(request.browserFingerprint);
    });
  }, retireConflictingInvitation: incoming => {
    const request = snapshotAuthorizationRequest(incoming);
    return exclusive(async () => {
      const active = await activeFingerprint(request);
      if (active === null || active === hex(request.browserFingerprint)) return false;
      // Only a live, locally issued invitation for this exact scope can resume listening.
      if (!request.pairingChallenge || request.pairingChallenge.length !== 32) throw new Error('pairing_denied');
      const key = hex(request.pairingChallenge);
      const invitation = pendingInvitations.get(key);
      const now = monotonicNowMs();
      if (!invitation || invitation.registration !== request.registration || invitation.runner !== request.runner ||
          !Number.isFinite(now) || now < invitation.createdMonotonicMs || now >= invitation.expiresMonotonicMs ||
          !pendingInvitations.delete(key)) throw new Error('pairing_denied');
      return true;
    });
  }, discardInvitation: challenge => {
    const key = hex(challenge);
    return exclusive(async () => pendingInvitations.delete(key));
  }, createInvitation: async (registration, runner) => exclusive(async () => {
    if (!validateLabel(registration) || !validateLabel(runner)) return fail();
    state = await readState(statePath);
    if (!state || state.privateKeyPkcs8 !== identityPkcs8 ||
        state.consumedChallenges.length >= MAX_CONSUMED_CHALLENGES) return fail();
    const privateKey = createPrivateKey({key: Buffer.from(state.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8'});
    const currentPublicKey = createPublicKey(privateKey).export({format: 'der', type: 'spki'}).subarray(-32);
    if (!equalBytes(currentPublicKey, publicKey)) return fail();
    const createdMonotonicMs = monotonicNowMs();
    const expiresMonotonicMs = createdMonotonicMs + INVITATION_LIFETIME_MS;
    if (!Number.isFinite(createdMonotonicMs) || createdMonotonicMs < 0 ||
        !Number.isFinite(expiresMonotonicMs) || expiresMonotonicMs <= createdMonotonicMs) return fail();
    for (const [challenge, invitation] of pendingInvitations)
      if (createdMonotonicMs >= invitation.expiresMonotonicMs) pendingInvitations.delete(challenge);
    if (pendingInvitations.size >= MAX_PENDING_INVITATIONS) return fail();
    let challenge: Buffer, key: string;
    do { challenge = randomBytes(32); key = challenge.toString('hex'); }
    while (pendingInvitations.has(key) || state.consumedChallenges.includes(key));
    pendingInvitations.set(key, Object.freeze({registration, runner, createdMonotonicMs,
      expiresMonotonicMs}));
    return JSON.stringify({version: 1, runner_public_key: encodeBase64url32(publicKey),
      pairing_challenge: encodeBase64url32(challenge)});
  }), authorize: incoming => authorize(incoming), negotiatedRenewal: selection => {
    const {registration, runner} = selection;
    const flow = renewalAttempt(provider, selection, monotonicNowMs);
    let digest: string | undefined;
    return Object.freeze({
      async begin(bytes: Uint8Array) {
        const reply = await flow.begin(bytes);
        if (reply) digest = reply.approval_sha256;
        return reply;
      },
      async confirmAnswer(id: string, challenge: string, observed: Uint8Array) {
        const expectedDigest = digest;
        digest = undefined;
        if (!expectedDigest || !(observed instanceof Uint8Array) || observed.length !== 32) return null;
        const browserFingerprint = Uint8Array.from(observed);
        const prompt = await flow.takeForConfirmation(id, challenge, browserFingerprint);
        if (!prompt) return null;
        return authorize({registration, runner, browserFingerprint,
          pairingChallenge: Uint8Array.from(Buffer.from(challenge, 'base64url'))}, {digest: expectedDigest, prompt});
      },
    });
  }});
  return provider;
}
