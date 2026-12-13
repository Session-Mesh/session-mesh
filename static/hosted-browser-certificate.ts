// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {browserCertificateSha256} from './browser-runner-follow.ts';

const DATABASE = 'session-mesh-hosted-account';
const STORE = 'browser-certificates';
const KEY = 'account';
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

function read(database: IDBDatabase): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try { transaction = database.transaction(STORE, 'readonly'); }
    catch { reject(unavailable()); return; }
    const request = transaction.objectStore(STORE).get(KEY);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(unavailable());
    transaction.onabort = () => reject(unavailable());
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

  return Object.freeze({loadOrCreate});
}
