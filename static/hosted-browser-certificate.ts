// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {exchangeRenewal, type RenewalChannel} from './browser-renewal-exchange.ts';
import type {BrowserPairedFollowOptions, RunnerSelection} from './browser-runner-follow.ts';
import {approvalDigest} from './browser-renewal-v1.ts';
import {browserCertificateSha256} from './browser-runner-follow.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';
import {encodeBase64url32, approvalActive, canonicalBase64url32, parseSignedEnvelope, verifySignedEnvelope} from './local-pairing-v1.ts';

const DATABASE = 'session-mesh-hosted-account';
const STORE = 'browser-certificates';
const KEY = 'account';
const PINNED_KEY = 'runner-pinned-key-v1';
const APPROVAL_KEY = 'runner-approval-v1';
const CERTIFICATE_NAME = 'ECDSA';
const CERTIFICATE_CURVE = 'P-256';

export type HostedBrowserCertificateStoreOptions = Readonly<{
  /** Override only to isolate tests or an embedding host's own account namespace. */
  databaseName?: string;
  indexedDB?: IDBFactory;
  now?: () => number;
  generateCertificate?: () => Promise<RTCCertificate>;
}>;

export type HostedBrowserCertificateStore = Readonly<{
  loadOrCreate(): Promise<RTCCertificate>;
  loadExisting(): Promise<RTCCertificate>;
}>;

export type HostedRunnerCertificateStoreOptions = Readonly<{
  /** Stable opaque account subject supplied by the authenticated embedding host. */
  accountNamespace: string;
  runner: RemoteRegistration;
  /** Explicit opt-in; omitted means certificate access is disabled. */
  enabled?: boolean;
  indexedDB?: IDBFactory;
  now?: () => number;
  generateCertificate?: () => Promise<RTCCertificate>;
}>;

export type HostedRunnerCertificate = Readonly<{
  browserCertificate: RTCCertificate;
  browserSha256: string;
}>;

type ActivePairing = {key: string; envelope: string; browserCertificate: RTCCertificate};
const expiredApproval = Symbol('expired');

export type HostedRunnerCertificateStore = Readonly<{
  /** Explicitly create or reuse this account/runner's certificate; returns only its pin. */
  prepare(): Promise<Readonly<{browserSha256: string}> | null>;
  /** Load an existing certificate and its pin without generating or authorizing anything. */
  load(): Promise<HostedRunnerCertificate | null>;
  /** An expired association exposes no key, certificate or approval. */
  renewalDigest(): Promise<string | null>;
  /** Prepare a fresh proof handshake only. No retained approval is passed to the transport. */
  prepareRenewal(selection: RunnerSelection, channel: RenewalChannel):
    Promise<Pick<BrowserPairedFollowOptions, 'browserCertificate' | 'pairing' | 'selection'> | null>;
  pairingStatus(): Promise<'expired' | 'certificate-expired' | ActivePairing | null>;
  /** Read only an active signed approval for this exact account, runner and stored certificate. */
  loadRetained(): Promise<ActivePairing | null>;
  loadApproval(runnerPublicKey: string): Promise<string | null>;
  /** Persist an approval only after the browser verified proof, ready and exact session selection. */
  saveVerifiedApproval(runnerPublicKey: string, envelope: string): Promise<boolean>;
}>;

const unavailable = () => new Error('hosted_browser_certificate_unavailable');

function certificate(value: unknown, now: number): RTCCertificate | null {
  try {
    if (typeof RTCCertificate === 'undefined' || !(value instanceof RTCCertificate) ||
        !Number.isFinite(value.expires) || value.expires <= now) return null;
    browserCertificateSha256(value);
    return value;
  } catch { return null; }
}

function open(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try { request = factory.open(name, 1); }
    catch { reject(unavailable()); return; }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(unavailable());
    request.onblocked = () => reject(unavailable());
  });
}

function read(database: IDBDatabase, key = KEY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try { transaction = database.transaction(STORE, 'readonly'); }
    catch { reject(unavailable()); return; }
    const request = transaction.objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(unavailable());
    transaction.onabort = () => reject(unavailable());
  });
}

function writeApproval(database: IDBDatabase, publicKey: string, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try { transaction = database.transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).put(value, APPROVAL_KEY);
      transaction.objectStore(STORE).put(publicKey, PINNED_KEY); }
    catch { reject(unavailable()); return; }
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(unavailable());
    transaction.onerror = () => reject(unavailable());
  });
}

/** Atomically reuse a valid row written by a concurrent page, or replace it. */
function storeIfMissing(database: IDBDatabase, candidate: RTCCertificate, now: () => number): Promise<RTCCertificate> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try { transaction = database.transaction(STORE, 'readwrite'); }
    catch { reject(unavailable()); return; }
    let chosen: RTCCertificate | null = null;
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      try { transaction.abort(); } catch { /* The transaction may already have ended. */ }
      reject(unavailable());
    };
    const request = transaction.objectStore(STORE).get(KEY);
    request.onsuccess = () => {
      try {
        chosen = certificate(request.result, now());
        if (chosen) return;
        if (!certificate(candidate, now())) return fail();
        transaction.objectStore(STORE).put(candidate, KEY);
        chosen = candidate;
      } catch { fail(); }
    };
    request.onerror = fail;
    transaction.oncomplete = () => {
      if (failed || !chosen) reject(unavailable());
      else resolve(chosen);
    };
    transaction.onabort = fail;
    transaction.onerror = fail;
  });
}

/**
 * Store one origin-bound WebRTC certificate in IndexedDB. This preserves the
 * browser's opaque key handle across reloads without exporting private key bytes.
 */
export function createHostedBrowserCertificateStore(
  options: HostedBrowserCertificateStoreOptions = {},
): HostedBrowserCertificateStore {
  const name = options.databaseName ?? DATABASE;
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(name)) throw new TypeError('hosted_browser_certificate_unavailable');
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const now = options.now ?? Date.now;
  const generate = options.generateCertificate ?? (() => {
    if (typeof RTCPeerConnection === 'undefined' || typeof RTCPeerConnection.generateCertificate !== 'function')
      return Promise.reject(unavailable());
    const algorithm = {name: CERTIFICATE_NAME, namedCurve: CERTIFICATE_CURVE};
    return RTCPeerConnection.generateCertificate(algorithm);
  });

  async function loadOrCreate(): Promise<RTCCertificate> {
    if (!factory || typeof factory.open !== 'function') throw unavailable();
    let database: IDBDatabase;
    try { database = await open(factory, name); }
    catch { throw unavailable(); }
    try {
      let existing: unknown;
      try { existing = await read(database); }
      catch { throw unavailable(); }
      const reusable = certificate(existing, now());
      if (reusable) return reusable;
      let generated: RTCCertificate;
      try { generated = await generate(); }
      catch { throw unavailable(); }
      if (!certificate(generated, now())) throw unavailable();
      try { return await storeIfMissing(database, generated, now); }
      catch { throw unavailable(); }
    } finally { database.close(); }
  }

  async function loadExisting(): Promise<RTCCertificate> {
    if (!factory || typeof factory.open !== 'function') throw unavailable();
    let database: IDBDatabase;
    try { database = await open(factory, name); }
    catch { throw unavailable(); }
    try {
      let existing: unknown;
      try { existing = await read(database); }
      catch { throw unavailable(); }
      const reusable = certificate(existing, now());
      if (!reusable) throw unavailable();
      return reusable;
    } finally { database.close(); }
  }

  return Object.freeze({loadOrCreate, loadExisting});
}

const RUNNER_ID = /^[\x21-\x7e]{1,128}$/;
const validRunner = (runner: RemoteRegistration) => RUNNER_ID.test(runner.registrationId) &&
  RUNNER_ID.test(runner.runnerId);
const validAccountNamespace = (value: string) => value.length > 0 && value.length <= 256 &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(value);

async function runnerDatabaseName(accountNamespace: string, runner: RemoteRegistration): Promise<string> {
  if (!globalThis.crypto?.subtle) throw unavailable();
  const material = new TextEncoder().encode(JSON.stringify([
    'session-mesh-hosted-runner-certificate-v1', accountNamespace,
    runner.registrationId, runner.runnerId,
  ]));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', material));
  const hex = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `session-mesh-runner-${hex}`;
}

/**
 * Prepare or load one origin-bound certificate in a database scoped by the
 * opaque account namespace and exact runner identity. A signed approval may
 * be retained only after the pairing proof; this store never grants authority.
 */
export function createHostedRunnerCertificateStore(
  options: HostedRunnerCertificateStoreOptions,
): HostedRunnerCertificateStore {
  if (!validAccountNamespace(options.accountNamespace) || !validRunner(options.runner)) throw unavailable();
  const now = options.now ?? Date.now;
  const certificateStore = async () => createHostedBrowserCertificateStore({
    databaseName: await runnerDatabaseName(options.accountNamespace, options.runner),
    ...(options.indexedDB ? {indexedDB: options.indexedDB} : {}),
    ...(options.generateCertificate ? {generateCertificate: options.generateCertificate} : {}),
    now,
  });

  async function prepare() {
    if (options.enabled !== true) return null;
    try {
      const store = await certificateStore();
      const certificate = await store.loadOrCreate();
      return {browserSha256: browserCertificateSha256(certificate)};
    } catch { return null; }
  }

  async function load() {
    if (options.enabled !== true) return null;
    try {
      const store = await certificateStore();
      const browserCertificate = await store.loadExisting();
      return {browserCertificate, browserSha256: browserCertificateSha256(browserCertificate)};
    } catch { return null; }
  }

  const openRunnerDatabase = async () => open(options.indexedDB ?? indexedDB,
    await runnerDatabaseName(options.accountNamespace, options.runner));

  const inspectApproval = async (source: unknown, runnerPublicKey: string,
    browserCertificate: RTCCertificate): Promise<string | null | typeof expiredApproval> => {
    try {
      // Check UTF-16 length before parseSignedEnvelope allocates UTF-8 bytes.
      if (typeof source !== 'string' || source.length > 2048 ||
          !canonicalBase64url32(runnerPublicKey)) return null;
      const envelope = parseSignedEnvelope(source);
      if (envelope.kind !== 'pairing_approval_v1') return null;
      const key = Uint8Array.from(atob(runnerPublicKey.replace(/-/g, '+').replace(/_/g, '/') + '='),
        value => value.charCodeAt(0));
      const approval = envelope.approval;
      const fingerprint = browserCertificateSha256(browserCertificate).replaceAll(':', '').toLowerCase();
      const approvedPin = [...approval.browserFingerprint].map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (key.length !== 32 || approval.runnerPublicKey.length !== 32 ||
          !key.every((byte, index) => byte === approval.runnerPublicKey[index]) ||
          approval.account !== options.accountNamespace ||
          approval.registration !== options.runner.registrationId ||
          approval.runner !== options.runner.runnerId || approvedPin !== fingerprint ||
          !await verifySignedEnvelope(envelope, key)) return null;
      const time = now();
      if (!Number.isFinite(time) || time >= browserCertificate.expires) return null;
      if (approvalActive(approval, Math.floor(time / 1000), browserCertificate.expires)) return source;
      return time >= approval.expiry * 1000 && approvalActive(approval, approval.issued, browserCertificate.expires)
        ? expiredApproval : null;
    } catch { return null; }
  };

  async function approvalFor(source: unknown, key: string, cert: RTCCertificate) {
    const result = await inspectApproval(source, key, cert);
    return typeof result === 'string' ? result : null;
  }

  async function loadApproval(runnerPublicKey: string): Promise<string | null> {
    if (options.enabled !== true) return null;
    try {
      const stored = await load();
      if (!stored) return null;
      const database = await openRunnerDatabase();
      try { return await approvalFor(await read(database, APPROVAL_KEY), runnerPublicKey,
        stored.browserCertificate); }
      finally { database.close(); }
    } catch { return null; }
  }

  async function saveVerifiedApproval(runnerPublicKey: string, envelope: string): Promise<boolean> {
    if (options.enabled !== true) return false;
    try {
      const stored = await load();
      if (!stored || !await approvalFor(envelope, runnerPublicKey, stored.browserCertificate)) return false;
      const database = await openRunnerDatabase();
      try { await writeApproval(database, runnerPublicKey, envelope); return true; }
      finally { database.close(); }
    } catch { return false; }
  }

  async function inspectStored() {
    const stored = await load();
    if (!stored) return null;
    try {
      const database = await openRunnerDatabase();
      try {
        const key = await read(database, PINNED_KEY);
        if (typeof key !== 'string' || !canonicalBase64url32(key)) return null;
        const source = await read(database, APPROVAL_KEY);
        if (typeof source !== 'string') return null;
        const envelope = await inspectApproval(source, key, stored.browserCertificate);
        if (envelope === expiredApproval) return {expiredSource: source, key, browserCertificate: stored.browserCertificate};
        return envelope ? {key, envelope, browserCertificate: stored.browserCertificate} : null;
      } finally { database.close(); }
    } catch { return null; }
  }

  async function pairingStatus() {
    const row = await inspectStored();
    if (row) return 'expiredSource' in row ? 'expired' as const : row;
    if (options.enabled !== true) return null;
    // Display only. Never regenerate a certificate just by opening the dialog.
    try {
      const database = await openRunnerDatabase();
      try {
        const stored = await read(database);
        if (stored instanceof RTCCertificate && Number.isFinite(stored.expires) &&
            stored.expires <= now()) return 'certificate-expired' as const;
      } finally { database.close(); }
    } catch { return null; }
    return null;
  }

  // Only for correlation during a separate renewal. Never return an expired grant.
  async function renewalDigest() {
    const row = await inspectStored();
    if (!row?.expiredSource) return null;
    try { return await approvalDigest(row.expiredSource); }
    catch { return null; }
  }

  async function prepareRenewal(selection: RunnerSelection, channel: RenewalChannel) {
    const {id, registrationId, runnerId} = selection;
    const account = options.accountNamespace;
    if (channel.id !== id || channel.negotiated !== true || channel.signal.aborted ||
        registrationId !== options.runner.registrationId || runnerId !== options.runner.runnerId) return null;
    const previous = await inspectStored();
    if (!previous?.expiredSource || channel.signal.aborted) return null;
    const signed = parseSignedEnvelope(previous.expiredSource);
    if (signed.kind !== 'pairing_approval_v1' || signed.approval.account !== account ||
        signed.approval.registration !== registrationId || signed.approval.runner !== runnerId) return null;
    const digest = await approvalDigest(previous.expiredSource);
    const pairingChallenge = await exchangeRenewal(channel, {
      renewalDigest: async () => (await renewalDigest()) === digest ? digest : null,
    });
    if (!pairingChallenge || channel.signal.aborted || channel.id !== id ||
        pairingChallenge === encodeBase64url32(signed.approval.pairingChallenge)) return null;
    return Object.freeze({selection: Object.freeze({id, registrationId, runnerId}),
      browserCertificate: previous.browserCertificate,
      pairing: Object.freeze({account, runnerPublicKey: previous.key, pairingChallenge})});
  }

  async function loadRetained() {
    const row = await inspectStored();
    return row && 'expiredSource' in row ? null : row;
  }

  return Object.freeze({prepare, load, loadApproval, loadRetained, pairingStatus, renewalDigest, prepareRenewal, saveVerifiedApproval});
}
