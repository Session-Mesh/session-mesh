// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// static/page-persistence.ts: under another transport adapter than the local one (the page marked
// data-mesh-storage="memory" by static/app.js), the modules bundled apart keep their state in the page's
// memory, never in the browser's storage; and a link to the page's own origin stays text when the adapter
// declares documents unsupported (data-mesh-documents="unsupported").
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {authTransactionStorage, browserStorage, claimOneUseRunnerInvitation, memoryOnly, pageOriginRefused} from '../static/page-persistence.ts';

class RecordingStorage {
  writes: string[] = [];
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.writes.push(key); this.values.set(key, value); }
}

function page(dataset: Record<string, string> = {}) {
  const local = new RecordingStorage(), session = new RecordingStorage();
  const document = {documentElement: {dataset}, baseURI: 'http://127.0.0.1:7000/'} as unknown as Document;
  const win = {document, localStorage: local, sessionStorage: session, location: {origin: 'http://127.0.0.1:7000'}} as unknown as Window;
  (document as unknown as {defaultView: Window}).defaultView = win;
  return {win, document, local, session};
}

describe('page persistence', () => {
  test('the local mesh uses the browser storage', () => {
    const {win, document, local, session} = page();
    assert.equal(memoryOnly(document), false);
    assert.equal(browserStorage(win, 'local'), local as unknown as Storage);
    assert.equal(browserStorage(win, 'session'), session as unknown as Storage);
    assert.equal(browserStorage(null, 'local'), undefined);
  });

  test('another adapter: a store in the page memory, shared by the callers of the page, nothing in the browser', () => {
    const {win, document, local, session} = page({meshStorage: 'memory'});
    assert.equal(memoryOnly(document), true);
    for (const kind of ['local', 'session'] as const) {
      const storage = browserStorage(win, kind)!;
      assert.notEqual(storage, kind === 'local' ? local as unknown as Storage : session as unknown as Storage);
      storage.setItem('mesh.projects.ui.v1', '["zqproject"]');
      assert.equal(browserStorage(win, kind)!.getItem('mesh.projects.ui.v1'), '["zqproject"]', 'the same store for every caller');
      assert.equal(storage.length, 1);
      assert.equal(storage.key(0), 'mesh.projects.ui.v1');
      storage.removeItem('mesh.projects.ui.v1');
      assert.equal(storage.getItem('mesh.projects.ui.v1'), null);
    }
    assert.notEqual(browserStorage(win, 'local'), browserStorage(win, 'session'));
    assert.deepEqual([local.writes, session.writes], [[], []]);
    assert.equal(authTransactionStorage(win), session as unknown as Storage,
      'the PKCE transaction must survive the identity redirect even when ordinary page state is memory-only');
    assert.notEqual(browserStorage(page({meshStorage: 'memory'}).win, 'local'), browserStorage(win, 'local'), 'one store per page');
  });

  test('auth transaction storage is tab-scoped and absent without a window', () => {
    const {win, session} = page();
    assert.equal(authTransactionStorage(win), session as unknown as Storage);
    assert.equal(authTransactionStorage(null), undefined);
  });

  test('only an invitation digest survives same-tab reload, independently of remote page memory', async () => {
    const {win, local, session} = page({meshStorage: 'memory'});
    const digest = 'a'.repeat(64);
    assert.equal(claimOneUseRunnerInvitation(win, digest), true);
    assert.equal(claimOneUseRunnerInvitation(win, digest), false);
    assert.deepEqual(local.writes, []);
    assert.deepEqual(session.writes, [`mesh-public-pairing-claimed-v1:${digest}`]);
    const reloadSpecifier = '../static/page-persistence.ts?runner-claim-reload-test';
    const reloaded: typeof import('../static/page-persistence.ts') = await import(reloadSpecifier);
    assert.equal(reloaded.claimOneUseRunnerInvitation(win, digest), false,
      'a new module instance cannot replay the same tab claim');
    assert.equal(claimOneUseRunnerInvitation(page({meshStorage: 'memory'}).win, digest), true,
      'another browser storage scope has an independent claim');
    assert.throws(() => claimOneUseRunnerInvitation(win, 'raw-qr'), /runner_invitation_digest_invalid/);
  });

  test('a link to the page origin stays text only when documents are unsupported', () => {
    const unsupported = page({meshDocuments: 'unsupported'}).document;
    for (const href of ['http://127.0.0.1:7000/view/v2.f.capability/tmp/notes.md', 'http://127.0.0.1:7000/', '/static/board.html'])
      assert.equal(pageOriginRefused(unsupported, href), true, href);
    for (const href of ['https://example.com/a', 'http://127.0.0.1:7001/view/x', 'https://127.0.0.1:7000/x'])
      assert.equal(pageOriginRefused(unsupported, href), false, href);
    assert.equal(pageOriginRefused(page().document, 'http://127.0.0.1:7000/view/x'), false, 'documents supported');
  });
});
