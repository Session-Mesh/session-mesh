// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What the modules bundled apart from static/app.js may keep in this browser and open from this page's
// origin, under the transport adapter MeshUI.start was given (static/transport-contract.ts).
//
// Under an adapter other than the local one, nothing the listing, the sessions or the documents give is
// kept in this browser: static/app.js marks the page with data-mesh-storage="memory" at start, and
// browserStorage then returns a store kept in the page's memory, lost when the page goes. The local
// mesh (no mark) uses the browser's own localStorage and sessionStorage, as before.
//
// When the adapter declares a document mode other than "same-origin", app.js marks the page with
// data-mesh-documents="<mode>" ("unsupported" or "request"): a link to this page's own origin would load a
// document from it outside the adapter, so pageOriginRefused tells the link builders to show the text
// without the link.

/** Whether the page keeps its state in memory only (another adapter than the local one). */
export function memoryOnly(doc: Document): boolean {
  return doc.documentElement.dataset.meshStorage === 'memory';
}

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(String(key)) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(String(key)); }
  setItem(key: string, value: string): void { this.values.set(String(key), String(value)); }
}

// On the window under a registered symbol, so that every bundle of the page (and static/app.js) shares it.
const MEMORY = Symbol.for('session-mesh.page-memory');
type PageMemory = {local: Storage; session: Storage};

/**
 * The page's localStorage or sessionStorage, or, when the page keeps its state in memory only, one kept
 * in the page's memory (the same one for every bundle of the page). Throws as the browser's own does
 * when storage is refused; undefined without a window.
 */
export function browserStorage(win: Window | null | undefined, kind: 'local' | 'session'): Storage | undefined {
  if (!win) return undefined;
  if (memoryOnly(win.document)) {
    const holder = win as unknown as {[MEMORY]?: PageMemory};
    const memory = holder[MEMORY] ??= {local: new MemoryStorage(), session: new MemoryStorage()};
    return memory[kind];
  }
  return kind === 'local' ? win.localStorage : win.sessionStorage;
}

/**
 * The short-lived OAuth state and verifier must survive a full redirect to the identity service and back.
 * They use the current origin's tab storage even when the rest of the page keeps its state in memory.
 */
export function authTransactionStorage(win: Window | null | undefined):
  Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  return win?.sessionStorage;
}

// A local runner QR is one-use even if the hosted page reloads. This stores only
// its SHA-256 digest in the current origin's tab storage, never the QR or session
// data. It deliberately bypasses memoryOnly, which is for remote Mesh UI state.
const claimedRunnerInvitations = new WeakMap<Window, Set<string>>();
const claimedWithoutWindow = new Set<string>();
export function claimOneUseRunnerInvitation(win: Window | null | undefined, digest: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new TypeError('runner_invitation_digest_invalid');
  const key = `mesh-public-pairing-claimed-v1:${digest}`;
  const claimed = win ? (claimedRunnerInvitations.get(win) ?? new Set<string>()) : claimedWithoutWindow;
  if (claimed.has(key)) return false;
  if (win) {
    const store = win.sessionStorage;
    if (store.getItem(key) !== null) return false;
    store.setItem(key, '1');
  }
  claimed.add(key);
  if (win) claimedRunnerInvitations.set(win, claimed);
  return true;
}

/** Whether a link to `href` must stay text: it names this page's own origin and the adapter's documents do not come from it. */
export function pageOriginRefused(doc: Document, href: string): boolean {
  const mode = doc.documentElement.dataset.meshDocuments;
  if (mode === undefined || mode === 'same-origin') return false;
  try { return new URL(href, doc.baseURI).origin === doc.defaultView?.location.origin; } catch { return true; }
}
