// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as signBytes} from 'node:crypto';
import {constants, lstatSync, renameSync, unlinkSync} from 'node:fs';
import {chmod, link, lstat, mkdir, open, unlink} from 'node:fs/promises';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {approvalActive, encodeApprovalInput, encodeSignedEnvelope, equalBytes, parseSignedEnvelope,
  verifySignedEnvelope, type ApprovalInput} from '../../static/local-pairing-v1.ts';

const MAX_APPROVAL_SECONDS = 7 * 86400;
const MAX_CHALLENGE_AGE_MS = 5 * 60_000;
const MAX_STATE_BYTES = 256_000;
const MAX_APPROVALS = 32;
// Keep every consumed challenge permanently; stop pairing when this bounded journal fills.
const MAX_CONSUMED_CHALLENGES = 1800;
const fail = (): never => { throw new Error('pairing_local_approval_invalid'); };

type StoredApproval = Readonly<{
  account: string; registration: string; runner: string; runnerPublicKey: string;
  browserFingerprint: string; approvalEnvelope: string;
}>;
type StoredState = Readonly<{
  schema: 1; privateKeyPkcs8: string; approvals: readonly StoredApproval[];
  consumedChallenges: readonly string[];
}>;
export type PairingConsentRequest = Readonly<{
  account: string; registration: string; runner: string; browserFingerprint: Uint8Array;
  pairingChallenge: Uint8Array; expiresAtSeconds: number;
}>;
export type LocalPairingDecision = Readonly<{
  mode: 'new' | 'existing'; account: string; registration: string; runner: string;
  runnerPublicKey: Uint8Array; browserFingerprint: Uint8Array; browserCertificateExpiresMs: number;
  approvalEnvelope: string; sign: (input: Uint8Array) => Promise<Uint8Array>;
  operatorConfirmed?: true; localChallenge?: Uint8Array; challengeCreatedMonotonicMs?: number;
}>;
export type LocalPairingProvider = Readonly<{
  authorize: (request: Readonly<{registration: string; runner: string; browserFingerprint: Uint8Array;
    pairingChallenge?: Uint8Array}>) => Promise<LocalPairingDecision | null>;
}>;
export type LocalPairingProviderOptions = Readonly<{
  /** Private state file; its parent directory is created with mode 0700. */
  statePath: string;
  account: string;
  /** Must display the complete tuple and return true only after an operator action. */
  confirm: (request: PairingConsentRequest) => Promise<boolean>;
  /** Peer certificate expiry in epoch milliseconds, derived from the observed certificate. */
  browserCertificateExpiresMs: (request: Readonly<{registration: string; runner: string;
    browserFingerprint: Uint8Array}>) => number;
  nowSeconds?: () => number;
  monotonicNowMs?: () => number;
}>;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const validateLabel = (value: string): boolean => typeof value === 'string' &&
  Buffer.byteLength(value, 'utf8') > 0 && Buffer.byteLength(value, 'utf8') <= 255 && !/[\x00-\x1f\x7f]/.test(value);

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, {recursive: true, mode: 0o700});
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) fail();
  await chmod(directory, 0o700);
}

async function readState(file: string): Promise<StoredState | undefined> {
  let info;
  try { info = await lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) return fail();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || (opened.mode & 0o077) !== 0 ||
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

async function writeState(file: string, state: StoredState, lock: StateLock): Promise<void> {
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
    // Keep ownership validation and the atomic replacement synchronous so an expired
    // lock owner cannot resume later and overwrite the newer owner's state.
    renameSync(temporary, file);
    const directoryHandle = await open(directory, constants.O_RDONLY);
    try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    await chmod(file, 0o600);
  } finally {
    if (handle) await handle.close();
    await unlink(temporary).catch(() => undefined);
  }
}

async function writeStateIfAbsent(file: string, state: StoredState): Promise<boolean> {
  const directory = path.dirname(file);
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
export async function createLocalPairingProvider(options: LocalPairingProviderOptions): Promise<LocalPairingProvider> {
  if (!path.isAbsolute(options.statePath) || !validateLabel(options.account) ||
      typeof options.confirm !== 'function' || typeof options.browserCertificateExpiresMs !== 'function') return fail();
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
  const exclusive = async <T>(action: () => Promise<T>): Promise<T> => {
    let release!: () => void;
    const prior = serialized;
    serialized = new Promise<void>(resolve => { release = resolve; });
    await prior;
    try { return await action(); } finally { release(); }
  };
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const monotonicNowMs = options.monotonicNowMs ?? (() => performance.now());

  return Object.freeze({authorize: async request => exclusive(async (): Promise<LocalPairingDecision | null> => {
    state = await readState(statePath);
    if (!state || state.privateKeyPkcs8 !== identityPkcs8) return fail();
    const privateKey = createPrivateKey({key: Buffer.from(state.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8'});
    const currentPublicKey = createPublicKey(privateKey).export({format: 'der', type: 'spki'}).subarray(-32);
    if (!equalBytes(currentPublicKey, publicKey)) return fail();
    if (!validateLabel(request.registration) || !validateLabel(request.runner) ||
        !(request.browserFingerprint instanceof Uint8Array) || request.browserFingerprint.length !== 32) return fail();
    const index = state!.approvals.findIndex(row => row.registration === request.registration && row.runner === request.runner);
    const existing = index >= 0 ? state!.approvals[index] : undefined;
    const fingerprint = hex(request.browserFingerprint);
    if (existing) {
      if (request.pairingChallenge || existing.account !== options.account || existing.browserFingerprint !== fingerprint ||
          existing.runnerPublicKey !== Buffer.from(publicKey).toString('hex')) return null;
      let envelope;
      try { envelope = parseSignedEnvelope(existing.approvalEnvelope); } catch { return fail(); }
      if (envelope.kind !== 'pairing_approval_v1' || !await verifySignedEnvelope(envelope, Uint8Array.from(publicKey)))
        return fail();
      const approval = envelope.approval;
      const certificateExpiresMs = options.browserCertificateExpiresMs(request);
      if (approval.account !== options.account || approval.registration !== request.registration ||
          approval.runner !== request.runner || !equalBytes(approval.browserFingerprint, request.browserFingerprint) ||
          !approvalActive(approval, nowSeconds(), certificateExpiresMs)) return null;
      return Object.freeze({mode: 'existing', account: existing.account, registration: existing.registration,
        runner: existing.runner, runnerPublicKey: Uint8Array.from(publicKey),
        browserFingerprint: Uint8Array.from(request.browserFingerprint), browserCertificateExpiresMs: certificateExpiresMs,
        approvalEnvelope: existing.approvalEnvelope,
        sign: async inputBytes => Uint8Array.from(signBytes(null, Buffer.from(inputBytes), privateKey))});
    }
    if (!request.pairingChallenge || request.pairingChallenge.length !== 32) return null;
    const challenge = hex(request.pairingChallenge);
    if (state!.consumedChallenges.includes(challenge)) return null;
    const started = monotonicNowMs();
    const issued = nowSeconds();
    const certificateExpiresMs = options.browserCertificateExpiresMs(request);
    if (!Number.isSafeInteger(issued) || !Number.isFinite(started) || started < 0 ||
        !Number.isFinite(certificateExpiresMs) || certificateExpiresMs <= issued * 1000) return null;
    const expiry = Math.min(issued + MAX_APPROVAL_SECONDS, Math.floor(certificateExpiresMs / 1000));
    if (expiry <= issued) return null;
    const consent = await options.confirm(Object.freeze({account: options.account, registration: request.registration,
      runner: request.runner, browserFingerprint: Uint8Array.from(request.browserFingerprint),
      pairingChallenge: Uint8Array.from(request.pairingChallenge), expiresAtSeconds: expiry}));
    const ended = monotonicNowMs();
    if (consent !== true || !Number.isFinite(ended) || ended < started || ended - started >= MAX_CHALLENGE_AGE_MS ||
        nowSeconds() >= expiry) return null;
    // Re-read under this provider's serialization before consuming; the final rename is the one-use commit.
    const lock = await acquireStateLock(statePath);
    if (!lock) return null;
    try {
      const refreshed = await readState(statePath);
      if (!refreshed || refreshed.privateKeyPkcs8 !== identityPkcs8 || refreshed.consumedChallenges.includes(challenge) ||
          refreshed.approvals.some(row => row.registration === request.registration && row.runner === request.runner)) return null;
      const confirmedNow = nowSeconds();
      const confirmedCertificateExpiry = options.browserCertificateExpiresMs(request);
      const confirmedExpiry = Math.min(expiry, Math.floor(confirmedCertificateExpiry / 1000));
      if (!Number.isSafeInteger(confirmedNow) || !Number.isFinite(confirmedCertificateExpiry) ||
          confirmedCertificateExpiry <= confirmedNow * 1000 || confirmedExpiry <= confirmedNow ||
          !Number.isFinite(monotonicNowMs()) || monotonicNowMs() - started >= MAX_CHALLENGE_AGE_MS) return null;
      const input: ApprovalInput = {runnerPublicKey: Uint8Array.from(publicKey), account: options.account,
        registration: request.registration, runner: request.runner,
        browserFingerprint: Uint8Array.from(request.browserFingerprint), pairingChallenge: Uint8Array.from(request.pairingChallenge),
        issued: confirmedNow, expiry: confirmedExpiry};
      const encoded = encodeApprovalInput(input);
      const signature = signBytes(null, Buffer.from(encoded), privateKey);
      const approvalEnvelope = encodeSignedEnvelope('pairing_approval_v1', encoded, Uint8Array.from(signature));
      const row: StoredApproval = {account: options.account, registration: request.registration, runner: request.runner,
        runnerPublicKey: Buffer.from(publicKey).toString('hex'), browserFingerprint: fingerprint, approvalEnvelope};
      if (refreshed.consumedChallenges.length >= MAX_CONSUMED_CHALLENGES || refreshed.approvals.length >= MAX_APPROVALS)
        return fail();
      const next: StoredState = {schema: 1, privateKeyPkcs8: refreshed.privateKeyPkcs8,
        approvals: [...refreshed.approvals, row], consumedChallenges: [...refreshed.consumedChallenges, challenge]};
      await writeState(statePath, next, lock);
      state = next;
      return Object.freeze({mode: 'new', account: options.account, registration: request.registration,
        runner: request.runner, runnerPublicKey: Uint8Array.from(publicKey),
        browserFingerprint: Uint8Array.from(request.browserFingerprint), browserCertificateExpiresMs: confirmedCertificateExpiry,
        approvalEnvelope, sign: async inputBytes => Uint8Array.from(signBytes(null, Buffer.from(inputBytes), privateKey)),
        operatorConfirmed: true, localChallenge: Uint8Array.from(request.pairingChallenge),
        challengeCreatedMonotonicMs: started});
    } finally {
      await releaseStateLock(lock);
    }
  })});
}
