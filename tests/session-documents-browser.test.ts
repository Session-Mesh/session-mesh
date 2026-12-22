// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A document opened by a mesh session in a real browser, and watched. Real PTY host sessions are
// created through /api/new; the "agent" is the test, which makes the request mesh-open would make,
// with the token the session's shell really holds. Replaces tests/browser/test_session_documents.py
// (all its cases, including the ones its Python markers called ci_browser_smoke). Needs MESH_CHROMIUM
// and MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import type {Page} from 'playwright-core';
import {Batch0Mesh, type DialogPage, png, skip, ui, writeDoc} from './browser-fixtures/batch0-harness.ts';
import {Agents, PANE_FRAME, clickLocalHtmlLink, layoutOf, openMesh, pageDoc, refreshPage, rewrite, showDocument,
  showLayout, viewFrame, waitLayout, webId} from './browser-fixtures/batch0-session-documents.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
// app.js script-scope bindings, used inside page functions (the interface's policy refuses eval).
declare const panes: any[];
declare const workspaceGroups: any[];
declare const webs: Map<string, any>;
declare const active: any;
declare const openWeb: (target: string, a?: unknown, options?: unknown) => void;
declare const closePane: (pane: unknown) => void;
declare const addPane: (id?: string) => void;
declare const addTab: (group: unknown, id: unknown) => any;
declare const setActive: (pane: unknown) => void;
declare const narrow: () => boolean;
declare const MAX_PANES: number;
declare let polling: boolean;
declare const liveOf: (sid: string, agent: string) => any;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const MTIME = 1_900_000_000;   // seconds

describe('session documents', {skip}, () => {
  let mesh: Batch0Mesh;
  let page: DialogPage;
  let agents: Agents;
  let homeDir: string;
  beforeEach(async () => {
    mesh = new Batch0Mesh();
    await mesh.start();
    page = await mesh.page();
    homeDir = mesh.homeDir();
    agents = new Agents(mesh, homeDir);
  });
  afterEach(async () => { await mesh.stop(); });

  const back = (): ReturnType<Page['locator']> => page.locator('section.pane [data-act="back"]:not([hidden])');

  // ---------------------------------------------------------------- routing

  test('the document goes into the pane right of its session when full', async () => {
    for (const name of ['sa', 'sb', 'sc']) await agents.start(name);
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa', 'sb', 'sc']);
    await agents.open('sb', doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', 'sb', webId(doc)]);
    await agents.open('sa', doc);   // a document shown elsewhere is reloaded where it is
    await refreshPage(page);
    await page.waitForTimeout(300);
    assert.deepEqual(await layoutOf(page), ['sa', 'sb', webId(doc)]);
  });

  test('the document takes the left neighbour at the right edge', async () => {
    for (const name of ['sa', 'sb', 'sc']) await agents.start(name);
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa', 'sb', 'sc']);
    await agents.open('sc', doc);
    await refreshPage(page);
    await page.waitForFunction(() => panes.some(pane => pane.id?.startsWith('web:')));
    assert.deepEqual(await layoutOf(page), ['sa', webId(doc), 'sc']);
  });

  test('room adds a column right after the session', async () => {
    for (const name of ['sa', 'sb']) await agents.start(name);
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa', 'sb']);
    await agents.open('sa', doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc), 'sb']);
  });

  test('a lone session gets a column to its right', async () => {
    await agents.start('sa');
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
  });

  test('a neighbouring web pane is reused', async () => {
    for (const name of ['sa', 'sb']) await agents.start(name);
    const old = pageDoc(homeDir, 'old'), next = pageDoc(homeDir, 'new');
    await showLayout(page, mesh, ['sa', webId(old), 'sb']);
    await agents.open('sb', next);
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(next), 'sb']);
    await agents.open('sa', pageDoc(homeDir, 'third'));
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(path.join(homeDir, 'p4b', 'third.html')), 'sb']);
  });

  test('a page that does not show the session changes nothing', async () => {
    for (const name of ['sa', 'sb']) await agents.start(name);
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa']);
    await agents.open('sb', doc);
    await refreshPage(page);
    const notShown = ui('open.docNotShown', {session: 'sb'}).split('{name}')[1]!;
    await page.waitForFunction(text => document.querySelector('#flash')!.textContent!.includes(text), notShown);
    assert.deepEqual(await layoutOf(page), ['sa']);
    assert.ok((await page.locator('#flash').textContent())!.includes('sb'));
  });

  test('a request without a session keeps the old placement', async () => {
    for (const name of ['sa', 'sb']) await agents.start(name);
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa', 'sb']);
    await agents.open(null, doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', 'sb', webId(doc)]);
  });

  test('a body-supplied session does not route a master request', async () => {
    for (const name of ['sa', 'sb']) await agents.start(name);
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa', 'sb']);
    await agents.open(null, doc, {session: 'sa'});
    await refreshPage(page);
    await waitLayout(page, ['sa', 'sb', webId(doc)]);   // not next to sa
  });

  test('opening the same document again reloads it', async () => {
    await agents.start('sa');
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa']);
    const loads: string[] = [];
    page.on('request', request => { if (request.url().includes('/view/')) loads.push(request.url()); });
    await agents.open('sa', doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    await page.waitForFunction(() => (document.querySelector('iframe.web:not([hidden])') as HTMLIFrameElement).src);
    await page.waitForTimeout(500);
    const first = loads.length;
    assert.ok(first >= 1);
    await agents.open('sa', doc, {reload: true});   // within the same second: the same signed URL
    await refreshPage(page);
    for (let i = 0; i < 50 && loads.length <= first; i++) await page.waitForTimeout(100);
    assert.ok(loads.length > first);
  });

  // ---------------------------------------------------------------- document history

  test('markdown navigation has a visible previous mesh view', async () => {
    const first = writeDoc(homeDir, 'p4b/history/first.md', '# first\n\n[next](second.md)\n');
    writeDoc(homeDir, 'p4b/history/second.md', '# second\n');
    const frame = await showDocument(page, mesh, first);
    await frame.locator('#doc', {hasText: 'first'}).waitFor();
    await frame.locator('#doc a', {hasText: 'next'}).click();
    await frame.locator('#doc', {hasText: 'second'}).waitFor();
    await back().waitFor();
    assert.equal(await back().getAttribute('aria-label'), ui('pane.back.to', {name: 'first.md'}));
    await back().click();
    await frame.locator('#doc', {hasText: 'first'}).waitFor();
  });

  test('nested local html links return one page at a time', async () => {
    const first = writeDoc(homeDir, 'p4b/history/first.html', "<!doctype html><a id='second' href='second.html'>second</a>");
    writeDoc(homeDir, 'p4b/history/second.html', "<!doctype html><p id='second-page'>second</p><a id='third' href='third.html'>third</a>");
    writeDoc(homeDir, 'p4b/history/third.html', "<!doctype html><p id='third-page'>third</p>");
    const frame = await showDocument(page, mesh, first);
    // Do not wait after body: readiness/ACK must make this immediate click
    // durable even while the outer iframe's first load is still pending.
    await clickLocalHtmlLink(page, '#second');
    await frame.locator('#second-page').waitFor();
    await back().waitFor();
    assert.equal(await back().getAttribute('aria-label'), ui('pane.back.previousTitle'));
    await clickLocalHtmlLink(page, '#third');
    await frame.locator('#third-page').waitFor();
    await back().click();
    await frame.locator('#second-page').waitFor();
    await back().click();
    await frame.locator('#second').waitFor();
    assert.equal(await back().count(), 0);
  });

  test('local html click retries ready until the parent acknowledges', async () => {
    // Drop the bridge's initial and pageshow announcements. The old bridge emitted exactly those two
    // messages, so an immediate click stayed pending forever. The retry is event-driven here.
    const first = writeDoc(homeDir, 'p4b/history/retry-ready/first.html', "<!doctype html><a id='second' href='second.html'>second</a>");
    writeDoc(homeDir, 'p4b/history/retry-ready/second.html', "<!doctype html><p id='second-page'>second</p>");
    await openMesh(page, mesh);
    await page.evaluate(() => {
      const prototype = Object.getPrototypeOf(panes[0]);
      const original = prototype.acceptFrameReady;
      let dropped = 0;
      const restore = (): void => {
        prototype.acceptFrameReady = original;
        delete (window as any).__restoreFrameReadyTest;
      };
      (window as any).__restoreFrameReadyTest = restore;
      prototype.acceptFrameReady = function (this: unknown, href: string) {
        if (dropped++ < 2) return;
        restore();
        return original.call(this, href);
      };
    });
    try {
      await page.evaluate(target => openWeb(target), first);
      const frame = page.frameLocator(PANE_FRAME);
      await frame.locator('body').waitFor();
      await clickLocalHtmlLink(page, '#second');
      await frame.locator('#second-page').waitFor();
    } finally {
      await page.evaluate(() => (window as any).__restoreFrameReadyTest?.());
    }
  });

  test('early html click waits for the initial frame load', async () => {
    // Hold a same-origin image so the link is clickable before the iframe emits its first load. A
    // bridge click in that interval must still receive Previous.
    let requested!: () => void, release!: () => void;
    const requestedSeen = new Promise<void>(resolve => { requested = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const holdAsset = async (route: import('playwright-core').Route): Promise<void> => {
      requested();
      await released;
      await route.continue().catch(() => {});
    };
    await page.route('**/slow.png*', holdAsset);
    const first = writeDoc(homeDir, 'p4b/history/early/first.html',
      "<!doctype html><a id='second' href='second.html'>second</a><img src='slow.png'>");
    writeDoc(homeDir, 'p4b/history/early/second.html', "<!doctype html><p id='second-page'>second</p>");
    writeDoc(homeDir, 'p4b/history/early/slow.png', png());
    let frame;
    try {
      frame = await showDocument(page, mesh, first);
      await requestedSeen;
      assert.equal(await page.evaluate(() => panes.find(pane => pane.id?.startsWith('web:')).frameLoadSerial), 0);
      await clickLocalHtmlLink(page, '#second');
      release();
      await frame.locator('#second-page').waitFor();
    } finally {
      release();
      await page.unroute('**/slow.png*', holdAsset);
    }
    await back().waitFor();
    await back().click();
    await frame.locator('#second').waitFor();
  });

  test('html history bridge precedes author script', async () => {
    // The framed response must install its own listeners before an author script can replace
    // `addEventListener`; the source itself makes a late bridge fail deterministically.
    const first = writeDoc(homeDir, 'p4b/history/listener/first.html', `<!doctype html>
      <script>window.addEventListener = () => { throw new Error('bridge was late'); };</script>
      <a id='second' href='second.html'>second</a>`);
    writeDoc(homeDir, 'p4b/history/listener/second.html', "<!doctype html><p id='second-page'>second</p>");
    const frame = await showDocument(page, mesh, first);
    await clickLocalHtmlLink(page, '#second');
    await frame.locator('#second-page').waitFor();
    await back().waitFor();
    await back().click();
    await frame.locator('#second').waitFor();
  });

  test('html history bridge preserves quoted prologue attributes', async () => {
    // A `>` is valid inside an attribute value: the bridge must follow the actual html/head start
    // tags. The parsed values also prove Chromium received a real bridge script.
    const first = writeDoc(homeDir, 'p4b/history/quoted-prologue/first.html', `<!-- provenance --><!doctype html>
      <html data-note="a>b"><head data-head='c>d'>
      <script>document.addEventListener('DOMContentLoaded', () => {
        document.querySelector('#attributes').textContent =
          document.documentElement.dataset.note + '|' + document.head.dataset.head + '|' + document.compatMode;
      });</script></head><body>
      <p id="attributes"></p></body></html>`);
    const frame = await showDocument(page, mesh, first);
    await frame.locator('#attributes').waitFor();
    assert.equal(await frame.locator('#attributes').textContent(), 'a>b|c>d|CSS1Compat');
  });

  test('utf16 html document remains readable without history bridge', async () => {
    const source = "<!doctype html><html><body><p id='encoded'>UTF-16 intact</p></body></html>";
    const first = writeDoc(homeDir, 'p4b/history/utf16/first.html',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(source, 'utf16le')]));
    const frame = await showDocument(page, mesh, first);
    assert.equal(await frame.locator('#encoded').textContent(), 'UTF-16 intact');
  });

  test('external html navigation never enters mesh history', async () => {
    const doc = writeDoc(homeDir, 'p4b/history/local.html',
      "<!doctype html><a id='external' href='https://example.invalid/leave'>leave</a>");
    const frame = await showDocument(page, mesh, doc);
    await frame.locator('#external').click();
    await page.waitForTimeout(100);
    assert.equal(await back().count(), 0);
  });

  test('html cannot create previous without an observed child load', async () => {
    // The raw document can send arbitrary postMessages, so the Mesh must still require the
    // child-frame load that follows its validated local-link intent.
    const script = `<script>
      setTimeout(() => {
        const token = new URLSearchParams(location.search).get('dt');
        const target = new URL('second.html', location.href);
        target.searchParams.set('dt', token);
        parent.postMessage({smesh: 'frame-history-push', token, url: target.href, navigation: 'fake'}, '*');
        parent.postMessage({smesh: 'frame-history-ready', token, url: target.href}, '*');
      }, 100);
    </script><p id='ready'>ready</p>`;
    const doc = writeDoc(homeDir, 'p4b/history/unloaded.html', script);
    const frame = await showDocument(page, mesh, doc);
    await frame.locator('#ready').waitFor();
    await page.waitForTimeout(250);
    assert.equal(await back().count(), 0);
  });

  // ---------------------------------------------------------------- watch

  const frameText = (): ReturnType<Page['locator']> => page.frameLocator(PANE_FRAME).locator('#t');

  test('a watched document reloads when the file changes', async () => {
    await agents.start('sa');
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc, {watch: true});
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    await frameText().waitFor();
    assert.equal(await frameText().textContent(), 'v1');
    rewrite(doc, 'v2', MTIME);
    await refreshPage(page);
    await page.waitForFunction(() => (document.querySelector('iframe.web:not([hidden])') as HTMLIFrameElement).contentWindow !== null);
    await frameText().filter({hasText: 'v2'}).waitFor();
  });

  test('an unwatched document is left alone', async () => {
    await agents.start('sa');
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    await frameText().waitFor();
    rewrite(doc, 'v2', MTIME);
    await refreshPage(page);
    await page.waitForTimeout(800);
    assert.equal(await frameText().textContent(), 'v1');
  });

  for (const statLatency of [0, 0.5])
    test(`polling asks for the mtime, not for a new url (stat latency ${statLatency})`, async () => {
      if (statLatency)
        await page.route('**/api/stat', async route => {
          // Deliberate network fixture: expose coalescing on a slow stat, while the assertions
          // below synchronize on completion, not time.
          await sleep(statLatency * 1000);
          await route.continue().catch(() => {});
        });
      await agents.start('sa');
      const doc = pageDoc(homeDir);
      await showLayout(page, mesh, ['sa']);
      await agents.open('sa', doc, {watch: true});
      await refreshPage(page);
      await waitLayout(page, ['sa', webId(doc)]);
      await frameText().waitFor();
      // refresh deliberately starts polling without awaiting network completion. Finish its
      // baseline before counting successive (not overlapping) polls.
      await page.waitForFunction(() => polling === false);
      const calls: string[] = [];
      page.on('request', request => { if (request.method() === 'POST') calls.push(request.url().split('/').pop()!); });
      for (let i = 0; i < 3; i++) {
        await refreshPage(page);
        await page.waitForFunction(() => polling === false);
      }
      assert.equal(calls.filter(call => call === 'stat').length, 3);
      assert.ok(!calls.includes('view'));
    });

  test('a deleted then recreated file reloads once it is back', async () => {
    await agents.start('sa');
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc, {watch: true});
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    await frameText().waitFor();
    fs.unlinkSync(doc);
    await refreshPage(page);
    await page.waitForTimeout(300);
    assert.deepEqual(await layoutOf(page), ['sa', webId(doc)]);   // nothing torn down
    rewrite(doc, 'v3', MTIME);
    await refreshPage(page);
    await frameText().filter({hasText: 'v3'}).waitFor();
  });

  test('closing a watched pane stops the polling', async () => {
    await agents.start('sa');
    const doc = pageDoc(homeDir);
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc, {watch: true});
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    await page.evaluate(() => closePane(panes[1]));
    const calls: string[] = [];
    page.on('request', request => { calls.push(request.url().split('/').pop()!); });
    await refreshPage(page);
    await page.waitForTimeout(300);
    assert.ok(!calls.includes('stat'));
  });

  // ---------------------------------------------------------------- scroll position of Markdown

  const LONG_MD = '# Long\n\n' + Array.from({length: 200}, (_, n) => `paragraph ${n}`).join('\n\n') + '\n';
  const longMarkdown = (): string => writeDoc(homeDir, 'p4b/long.md', LONG_MD);
  const scrollY = (): Promise<number> => page.frameLocator(PANE_FRAME).locator('#doc').evaluate(() => window.scrollY);

  test('a watched markdown page keeps its scroll position across a reload', async () => {
    await agents.start('sa');
    const doc = longMarkdown();
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc, {watch: true});
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    const body = page.frameLocator(PANE_FRAME).locator('#doc');
    await body.filter({hasText: 'paragraph 199'}).waitFor();
    await body.evaluate(() => window.scrollTo(0, 900));
    await page.waitForFunction(id => webs.get(id).scrollY >= 800, webId(doc));
    fs.writeFileSync(doc, LONG_MD + '\nappended after the reload\n');
    fs.utimesSync(doc, MTIME, MTIME);
    await refreshPage(page);
    await body.filter({hasText: 'appended after the reload'}).waitFor();
    for (let i = 0; i < 50 && await scrollY() < 800; i++) await page.waitForTimeout(100);
    assert.ok(await scrollY() >= 800);
  });

  test('scroll reports from anything but a markdown pane are ignored', async () => {
    await agents.start('sa');
    const doc = writeDoc(homeDir, 'p4b/spoof.html', "<!doctype html><p id='t'>x</p><script>parent.postMessage("
      + "{smesh: 'scroll', y: 777}, '*')</script>");
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    await page.frameLocator(PANE_FRAME).locator('#t').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(id => webs.get(id).scrollY, webId(doc)), undefined);
  });

  test('a scroll report not sent by the pane frame is ignored', async () => {
    await agents.start('sa');
    const doc = longMarkdown();
    await showLayout(page, mesh, ['sa']);
    await agents.open('sa', doc);
    await refreshPage(page);
    await waitLayout(page, ['sa', webId(doc)]);
    await page.frameLocator(PANE_FRAME).locator('#doc').filter({hasText: 'paragraph 199'}).waitFor();
    await page.evaluate(() => window.postMessage({smesh: 'scroll', y: 5000}, '*'));
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(id => webs.get(id).scrollY, webId(doc)), undefined);
  });

  // ---------------------------------------------------------------- a document shows a conversation

  const SID = '01900000-0000-0000-0000-000000000789';
  const OTHER_SID = '01900000-0000-0000-0000-000000000790';
  const HID = `h:claude:${SID}`;
  const GOTO = `agent: 'claude', id: '${SID}'`;
  // a local page that posts window.MSGS (built in the frame, see postOnClick) on a click on #go,
  // shows whether the mesh answered it with caps, and posts a valid request when its parent sends
  // "post-now" (a message, not a gesture)
  const ASKING_PAGE = `<!doctype html><button id='go'>go</button><p id='caps'></p><script>
  window.clicks = 0;
  addEventListener('message', (e) => {
    if (e.source !== parent) return;
    if (e.data?.smesh === 'caps') document.getElementById('caps').textContent = 'caps';
    if (e.data !== 'post-now') return;
    const t = new URLSearchParams(location.search).get('dt');
    parent.postMessage({smesh: 'goto-session', agent: 'claude', id: '${SID}', token: t}, '*');
    parent.postMessage({smesh: 'hello', token: t}, '*');
  });
  document.getElementById('go').addEventListener('click', (event) => {
    window.clicks++;
    if (document.testClickNonce) parent.postMessage({testClickAck: document.testClickNonce, clicks: window.clicks,
      trusted: event.isTrusted, active: navigator.userActivation.isActive}, '*');
    for (const m of window.MSGS || []) parent.postMessage(m, '*');
  });
</script>`;
  // the mesh window's view of the next goto-session it receives: the activation and the frame's
  // focus at that moment
  const recordGoto = (selector: string): Promise<void> => page.evaluate(selector => {
    (window as any).seenGoto = null;
    addEventListener('message', e => {
      if (e.data?.smesh === 'goto-session' && (window as any).seenGoto === null)
        (window as any).seenGoto = {active: navigator.userActivation.isActive,
          focused: document.activeElement === document.querySelector(selector)};
    });
  }, selector);

  const transcript = (sid: string) => ({agent: 'claude', id: sid, name: `Conversation ${sid.slice(-3)}`, cwd: '/tmp',
    n_user: 1, n_assistant: 1, updated: 100, started: 90, tin: 0, tout: 0, tcr: 0, tcw: 0});

  /** The mesh showing `doc`, with conversation cards served and every card fetch recorded. */
  async function showAskingDocument(doc: string, options: {keepMesh?: boolean; source?: boolean} = {}): Promise<string[]> {
    const fetched: string[] = [];
    await page.route('**/api/history/claude/*', async route => {
      fetched.push(route.request().url());
      await route.fulfill({json: transcript(route.request().url().split('/').pop()!)});
    });
    const {keepMesh, ...opts} = options;
    if (!keepMesh) await openMesh(page, mesh);
    await page.evaluate(([target, o]) => openWeb(target as string, undefined, o), [doc, opts]);
    await page.frameLocator(PANE_FRAME).locator('body').waitFor();
    const pane = webId(doc) + (opts.source ? '#source' : '');
    await page.waitForFunction(id => panes.some(p => p.id === id && p.identityLoad === 'frame-loaded'), pane);
    if (doc.endsWith('.html') && !opts.source)
      // settled: a page still loading (Playwright attaching to it) counts as a gesture, and what
      // the test set in it would be lost
      await page.waitForFunction(id => panes.some(p => p.id === id && p.frameInitialReady), pane);
    return fetched;
  }

  const meshState = (): Promise<{ids: string[]; active: number}> =>
    page.evaluate(() => ({ids: panes.map(p => p.id || ''), active: panes.indexOf(active)}));

  const paneCounts = (): Promise<number[]> => page.evaluate(() => [panes.length, workspaceGroups.length]);

  /** The mesh honours a request only while the frame holds the focus; focusing first states that precondition. */
  async function focusFrame(): Promise<void> {
    await page.locator(PANE_FRAME).focus();
    assert.ok(await page.evaluate(s => document.activeElement === document.querySelector(s), PANE_FRAME));
  }

  async function clickSessionLink(text: string, expect = HID): Promise<void> {
    await focusFrame();
    await page.frameLocator(PANE_FRAME).getByRole('link', {name: text}).click();
    await page.waitForFunction(id => active?.id === id, expect, {timeout: 5000});
  }

  /** One click on #go in the pane's frame (a real user gesture) so that it posts `messages`, a JS
   * expression over the frame's load token `t`. */
  async function postOnClick(messages: string, keyboard = false): Promise<void> {
    const frame = await viewFrame(page);
    const nonce = crypto.randomBytes(16).toString('hex');
    await page.evaluate(([selector, nonce]) => {
      const source = (document.querySelector(selector!) as HTMLIFrameElement | null)?.contentWindow;
      if (!source) throw new Error('document frame unavailable before click');
      const witness: any = {nonce, acknowledged: false, source};
      witness.listener = (event: MessageEvent): void => {
        // A removed iframe's WindowProxy may no longer be available at delivery. The per-document
        // random nonce still binds an acknowledgement to that click.
        if ((event.source === source || event.source === null) && event.data?.testClickAck === nonce) {
          witness.acknowledged = true;
          witness.clicks = event.data.clicks;
          witness.trusted = event.data.trusted && event.data.active;
        }
      };
      (window as any).testClickWitness = witness;
      addEventListener('message', witness.listener);
    }, [PANE_FRAME, nonce]);
    try {
      // A string is an expression for Playwright (the /view document's policy refuses eval, an
      // expression is evaluated through the protocol): an immediately invoked function.
      await frame.evaluate(`(() => {
        const t = new URLSearchParams(location.search).get('dt');
        window.MSGS = ${messages};
        window.clicks = 0;
        document.testClickNonce = ${JSON.stringify(nonce)};
      })()`);
      await focusFrame();
      const button = frame.locator('#go');
      if (keyboard) {
        // Native button activation avoids hit-testing the opaque surface after column relayout.
        await button.press('Enter');
      } else {
        // Synchronize the opaque child's painted surface before physical input.
        await button.screenshot();
        await button.click();
      }
      try {
        await page.waitForFunction(n => (window as any).testClickWitness?.nonce === n
          && (window as any).testClickWitness.acknowledged, nonce, {timeout: 5000});
        assert.equal(await page.evaluate(() => (window as any).testClickWitness.clicks), 1);
        assert.equal(await page.evaluate(() => (window as any).testClickWitness.trusted), true);
      } catch (error) {
        let same: boolean;
        try {
          same = !frame.isDetached() && await frame.evaluate(n => (document as any).testClickNonce === n, nonce);
        } catch { same = false; }   // execution context was destroyed during replacement
        throw new Error(`click not acknowledged by the prepared document (${same ? 'same document' : 'document replaced or detached'}): ${error}`);
      }
    } finally {
      await page.evaluate(n => {
        const witness = (window as any).testClickWitness;
        if (witness?.nonce === n) {
          removeEventListener('message', witness.listener);
          delete (window as any).testClickWitness;
        }
      }, nonce);
    }
  }

  async function assertNothingShown(before: unknown, fetched: string[]): Promise<void> {
    await page.waitForTimeout(500);
    assert.deepEqual(await meshState(), before);
    assert.deepEqual(fetched, []);
    assert.ok(!(await page.evaluate(() => panes.map(p => p.id))).includes(HID));
  }

  const cardShown = (): Promise<void> =>
    page.locator('.card.hist').getByText(`Conversation ${SID.slice(-3)}`).waitFor();

  test('a markdown session link shows the conversation in a new column beside the document', async () => {
    const doc = writeDoc(homeDir, 'p4b/goto/links.md', `# Links\n\n[the conversation](#${HID})\n`);
    const fetched = await showAskingDocument(doc);
    const before = await paneCounts();
    await clickSessionLink('the conversation');
    assert.deepEqual(await paneCounts(), [before[0]! + 1, before[1]! + 1]);
    // the document stays, in its own column, shown, and the conversation is in the column right of it
    assert.ok(await page.evaluate(([doc, hid]) => {
      const d = panes.find(p => p.id === doc), h = panes.find(p => p.id === hid);
      const at = (p: any): number => workspaceGroups.indexOf(p.group);
      return d.group !== h.group && at(h) === at(d) + 1 && d.group.selected === d && !d.el.closest('[hidden]')
        && d.el.getBoundingClientRect().width > 0;
    }, [webId(doc), HID]));
    await cardShown();
    assert.equal(fetched.length, 1);
    // the document is still readable once its frame has reloaded
    await page.frameLocator(PANE_FRAME).locator('#doc').getByRole('link', {name: 'the conversation'}).waitFor();
  });

  for (const hiddenSibling of [false, true])
    test(`at the column cap the conversation replaces the other pane, not the document (${hiddenSibling ? 'hidden-sibling-tab' : 'single-tab'})`, async () => {
      const doc = writeDoc(homeDir, 'p4b/goto/cap.html', ASKING_PAGE);
      await showAskingDocument(doc);
      await page.evaluate(() => { while (workspaceGroups.length < MAX_PANES) addPane(); });   // the cap
      // the first other pane was active more recently than the second
      await page.evaluate(id => {
        const others = panes.filter(p => p.id !== id);
        (window as any).first = others[0]; (window as any).second = others[1];
        setActive((window as any).second); setActive((window as any).first);
        const d = panes.find(p => p.id === id); d.group.select(d); setActive(d);
      }, webId(doc));
      if (hiddenSibling)
        // A more recently active hidden tab of the asking group must not win over a different
        // column: selecting it would hide the document.
        await page.evaluate(id => {
          const d = panes.find(p => p.id === id);
          (window as any).sibling = addTab(d.group, null);
          setActive((window as any).sibling);
          d.group.select(d); setActive(d);
        }, webId(doc));
      assert.deepEqual(await page.evaluate(() => [workspaceGroups.length, MAX_PANES]), [3, 3]);
      await page.waitForFunction(id => panes.some(p => p.id === id && p.identityLoad === 'frame-loaded'), webId(doc));
      await page.waitForFunction(id => panes.some(p => p.id === id && p.frameInitialReady), webId(doc));
      if (hiddenSibling) {
        // Layout-only regression: dispatch one DOM click with explicit browser activation and
        // iframe focus. Resolve the button through a frame locator so Playwright waits for the
        // document content after the tab selection, not just the earlier frame-ready handshake.
        // This is not physical-gesture evidence; the existing security cases retain their
        // physical-click helper.
        await focusFrame();
        await page.frameLocator(PANE_FRAME).locator('#go').evaluate((button, sid) => {
          if (!navigator.userActivation.isActive) throw new Error('browser activation required');
          const token = new URLSearchParams(location.search).get('dt');
          (window as any).MSGS = [{smesh: 'goto-session', agent: 'claude', id: sid, token}];
          (button as HTMLButtonElement).click();
        }, SID);
      } else {
        await postOnClick(`[{smesh: 'goto-session', ${GOTO}, token: t}]`, true);
      }
      await page.waitForFunction(id => active?.id === id, HID, {timeout: 5000});
      assert.deepEqual(await paneCounts(), [3 + Number(hiddenSibling), 3]);
      if (hiddenSibling)
        assert.ok(await page.evaluate(() => (window as any).sibling.id !== active.id
          && (window as any).sibling.group.selected !== (window as any).sibling));
      // the most recently active other pane (first) shows it; the document is still there, selected
      assert.equal(await page.evaluate(() => active === (window as any).first), true);
      assert.ok(await page.evaluate(([id, hid]) => {
        const d = panes.find(p => p.id === id);
        return !!d && d.group.selected === d && (window as any).second.id !== hid;
      }, [webId(doc), HID]));
      await cardShown();
    });

  test('in a one-pane layout with another pane the conversation replaces it', async () => {
    const doc = writeDoc(homeDir, 'p4b/goto/narrow.html', ASKING_PAGE);
    await showAskingDocument(doc);
    await page.evaluate(() => addPane());
    await page.evaluate(id => {
      (window as any).other = active;
      const d = panes.find(p => p.id === id); d.group.select(d); setActive(d);
    }, webId(doc));
    await page.setViewportSize({width: 600, height: 800});
    assert.equal(await page.evaluate(() => narrow()), true);
    await page.waitForFunction(id => panes.some(p => p.id === id && p.frameInitialReady), webId(doc));
    const before = await paneCounts();
    await postOnClick(`[{smesh: 'goto-session', ${GOTO}, token: t}]`);
    await page.waitForFunction(id => active?.id === id, HID, {timeout: 5000});
    assert.deepEqual(await paneCounts(), before);
    assert.equal(await page.evaluate(() => active === (window as any).other), true);
    assert.ok(await page.evaluate(id => panes.some(p => p.id === id), webId(doc)));
  });

  test('in a one-pane layout with no other pane a new tab of the document column is used', async () => {
    const doc = writeDoc(homeDir, 'p4b/goto/lone.html', ASKING_PAGE);
    await page.setViewportSize({width: 600, height: 800});
    await showAskingDocument(doc);
    assert.deepEqual(await page.evaluate(() => [narrow(), panes.length]), [true, 1]);
    await postOnClick(`[{smesh: 'goto-session', ${GOTO}, token: t}]`);
    await page.waitForFunction(id => active?.id === id, HID, {timeout: 5000});
    assert.deepEqual(await paneCounts(), [2, 1]);
    assert.ok(await page.evaluate(id => panes.some(p => p.id === id), webId(doc)));
  });

  test('a session link to a shown conversation focuses its pane', async () => {
    const doc = writeDoc(homeDir, 'p4b/goto/again.md', `[again](#${HID})\n`);
    await showAskingDocument(doc);
    await clickSessionLink('again');
    const count = await page.evaluate(() => panes.length);
    // back to the document's tab after the gap, the same link again: no new tab, the card's pane is active
    await page.evaluate(id => { const d = panes.find(p => p.id === id); d.group.select(d); setActive(d); }, webId(doc));
    await page.waitForTimeout(1100);   // past GOTO_GAP_MS
    await page.frameLocator(PANE_FRAME).locator('#doc').getByRole('link', {name: 'again'}).waitFor();
    await clickSessionLink('again');
    assert.equal(await page.evaluate(() => panes.length), count);
    assert.equal(await page.evaluate(id => panes.filter(p => p.id === id).length, HID), 1);
  });

  test('a local html page learns it may ask and shows a conversation on a click', async () => {
    const doc = writeDoc(homeDir, 'p4b/goto/ask.html', ASKING_PAGE);
    const fetched = await showAskingDocument(doc);
    const before = await page.evaluate(() => panes.length);
    await postOnClick("[{smesh: 'hello', token: t}]");
    await page.frameLocator(PANE_FRAME).locator('#caps').filter({hasText: 'caps'}).waitFor({timeout: 5000});
    assert.equal(await page.evaluate(() => panes.length), before);   // hello only answers
    await postOnClick(`[{smesh: 'goto-session', agent: 'claude', id: '${SID}', token: t}]`);
    await page.waitForFunction(id => active?.id === id, HID, {timeout: 5000});
    assert.equal(await page.evaluate(() => panes.length), before + 1);
    assert.ok(await page.evaluate(id => panes.some(p => p.id === id), webId(doc)));
    await cardShown();
    assert.equal(fetched.length, 1);
  });

  for (const agent of ['gemini', 'fixture-doc-agent'])
    test(`a document shows ${agent} history without starting a session`, async () => {
      const target = `h:${agent}:${SID}`;
      const fetched: string[] = [], actions: string[] = [];
      await page.route(`**/api/history/${agent}/*`, async route => {
        fetched.push(route.request().url());
        assert.equal(route.request().method(), 'GET');
        await route.fulfill({json: {...transcript(SID), agent}});
      });
      const doc = writeDoc(homeDir, `p4b/goto/${agent}.html`, ASKING_PAGE);
      await showAskingDocument(doc);
      const before = (await mesh.hostList()).map(({name, pid, created}) => ({name, pid, created}));
      page.on('request', request => {
        const url = new URL(request.url());
        if (request.method() === 'POST' && (url.pathname === '/api/new' || url.pathname === '/api/history/resume'
          || url.pathname.startsWith('/api/session-actions/'))) actions.push(url.pathname);
      });
      // Same signed-in document token, physical keyboard click and frame focus
      // witness as the existing security cases; only History name syntax varies.
      await postOnClick(`[{smesh: 'goto-session', agent: '${agent}', id: '${SID}', token: t}]`, true);
      await page.waitForFunction(id => active?.id === id, target, {timeout: 5000});
      await cardShown();
      assert.equal(fetched.length, 1);
      assert.ok(fetched[0]!.endsWith(`/api/history/${agent}/${SID}`));
      assert.ok(await page.evaluate(id => panes.some(p => p.id === id), webId(doc)), 'the requesting document remains open');
      assert.deepEqual(actions, [], 'History navigation never submits a resume, new-session or session action');
      assert.deepEqual((await mesh.hostList()).map(({name, pid, created}) => ({name, pid, created})), before,
        'History navigation creates no PTY');
    });

  const malformed: [string, string][] = [
    ['wrong-token', `[{smesh: 'hello', token: 'x' + t}, {smesh: 'goto-session', ${GOTO}, token: 'x' + t}]`],
    ['missing-token', `[{smesh: 'hello'}, {smesh: 'goto-session', ${GOTO}}]`],
    ['extra-key', `[{smesh: 'hello', token: t, extra: 1}, {smesh: 'goto-session', ${GOTO}, token: t, extra: 1}]`],
    ['bad-agent', `[{smesh: 'goto-session', agent: '../gemini', id: '${SID}', token: t}]`],
    ['bad-id', "[{smesh: 'goto-session', agent: 'claude', id: '../short', token: t}]"],
  ];
  for (const [label, messages] of malformed)
    test(`a malformed session request is ignored (${label})`, async () => {
      const doc = writeDoc(homeDir, 'p4b/goto/bad.html', ASKING_PAGE);
      const fetched = await showAskingDocument(doc);
      const before = await meshState();
      await postOnClick(messages, true);
      await assertNothingShown(before, fetched);
      assert.equal(await page.frameLocator(PANE_FRAME).locator('#caps').textContent(), '');
    });

  test('a session request without a user gesture is ignored', async () => {
    // the same page answers hello (its token is good) but its unclicked request shows nothing
    const doc = writeDoc(homeDir, 'p4b/goto/onload.html', ASKING_PAGE);
    const fetched = await showAskingDocument(doc);
    const before = await meshState();
    await recordGoto(PANE_FRAME);
    // Playwright evaluates as a user gesture: spend that activation first (a popup consumes it for
    // the whole frame tree), then have the page post, from a message, not a click; the page is
    // asked again until its messages arrive
    await page.evaluate(async selector => {
      const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
      for (let i = 0; i < 60 && navigator.userActivation.isActive; i++) {
        window.open('about:blank')?.close();
        if (navigator.userActivation.isActive) await wait(100);
      }
      for (let i = 0; i < 30 && (window as any).seenGoto === null; i++) {
        (document.querySelector(selector) as HTMLIFrameElement).contentWindow!.postMessage('post-now', '*');
        await wait(100);
      }
    }, PANE_FRAME);
    assert.equal((await page.evaluate(() => (window as any).seenGoto)).active, false);
    await page.frameLocator(PANE_FRAME).locator('#caps').filter({hasText: 'caps'}).waitFor({state: 'attached', timeout: 5000});
    await assertNothingShown(before, fetched);
  });

  test('a gesture elsewhere in the mesh does not let a document ask', async () => {
    // a person clicks the mesh outside the document (its own tab button): the activation is
    // mesh-wide, but the frame does not hold the focus, so its request is ignored
    const doc = writeDoc(homeDir, 'p4b/goto/elsewhere.html', ASKING_PAGE);
    const fetched = await showAskingDocument(doc);
    await recordGoto(PANE_FRAME);
    await page.locator('[role="tab"]', {hasText: ui('pane.tabLabel', {kind: ui('pane.kind.document'), name: 'elsewhere.html'})}).click();
    const before = await meshState();
    // the document posts at once, while that click's activation lasts
    await page.evaluate(async selector => {
      for (let i = 0; i < 30 && (window as any).seenGoto === null; i++) {
        (document.querySelector(selector) as HTMLIFrameElement).contentWindow!.postMessage('post-now', '*');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }, PANE_FRAME);
    assert.deepEqual(await page.evaluate(() => (window as any).seenGoto), {active: true, focused: false});
    await assertNothingShown(before, fetched);
  });

  for (const shown of [false, true])
    test(`session requests within one second are throttled (${shown ? 'already-shown' : 'new-column'})`, async () => {
      // Two ids posted from one click. When the first opens a new column, the document loses the
      // focus; when it is already shown in another column, the document keeps the focus and only
      // the per-pane gap refuses the second.
      const doc = writeDoc(homeDir, 'p4b/goto/twice.html', ASKING_PAGE);
      const fetched = await showAskingDocument(doc);
      if (shown) {
        const loads = await page.evaluate(id => panes.find(p => p.id === id).frameLoadSerial, webId(doc));
        const witness = crypto.randomUUID();
        await (await viewFrame(page)).evaluate(witness => document.body.dataset.layoutWitness = witness, witness);
        await page.evaluate(id => addPane(id), HID);
        await cardShown();
        // Adding a column must preserve the loaded document and its in-frame state.
        assert.equal(await page.evaluate(id => panes.find(p => p.id === id).frameLoadSerial, webId(doc)), loads);
        assert.equal(await (await viewFrame(page)).evaluate(() => document.body.dataset.layoutWitness), witness);
        await page.evaluate(id => setActive(panes.find(p => p.id === id)), webId(doc));
        fetched.length = 0;
      }
      const before = await page.evaluate(() => panes.length);
      await postOnClick(`[{smesh: 'goto-session', ${GOTO}, token: t},`
        + ` {smesh: 'goto-session', agent: 'claude', id: '${OTHER_SID}', token: t}]`, true);
      await page.waitForFunction(id => active?.id === id, HID, {timeout: 5000});
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => panes.length), before + (shown ? 0 : 1));
      assert.equal(await page.evaluate(id => panes.filter(p => p.id === id).length, HID), 1);
      assert.ok(!(await page.evaluate(id => panes.some(p => p.id === id), `h:claude:${OTHER_SID}`)));
      assert.deepEqual(fetched.map(url => url.split('/').pop()), shown ? [] : [SID]);
    });

  test('a conversation running in the mesh is shown without taking the keyboard', async () => {
    // a mesh shell playing the claude conversation SID: its terminal is shown, not typed into
    await agents.start('sa');
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch();
      const body = await response.json() as {mesh: {name?: string; agent?: object}[]};
      for (const s of body.mesh)
        if (s.name === 'sa') s.agent = {...(s.agent ?? {}), type: 'claude', session_id: SID};
      await route.fulfill({response, json: body});
    });
    const doc = writeDoc(homeDir, 'p4b/goto/live.md', `[live](#${HID})\n`);
    await showLayout(page, mesh, ['']);
    await page.waitForFunction(sid => liveOf(sid, 'claude')?.id === 'sa', SID);
    const fetched = await showAskingDocument(doc, {keepMesh: true});
    await clickSessionLink('live', 'sa');
    // the terminal attaches and draws, yet the keyboard stays out of it
    await page.waitForFunction(() => active?.conn && !active.conn.initializing && !active.termEl.hidden, undefined, {timeout: 5000});
    await page.waitForTimeout(500);
    assert.ok(!(await page.evaluate(() => active.el.contains(document.activeElement))));
    assert.deepEqual(fetched, []);
  });

  for (const [label, name, opts] of [['text', 'plain.txt', {}], ['html-source-view', 'viewed.html', {source: true}]] as const)
    test(`a pane that did not opt in cannot ask (${label})`, async () => {
      const doc = writeDoc(homeDir, `p4b/goto/${name}`, '<!doctype html><p>plain</p>\n');
      const fetched = await showAskingDocument(doc, opts);
      const before = await meshState();
      const frame = await viewFrame(page);
      await frame.evaluate(() => {
        (window as any).caps = false;
        addEventListener('message', e => { if (e.data?.smesh === 'caps') (window as any).caps = true; });
      });
      await focusFrame();
      await frame.locator('body').click();   // a gesture in the focused frame, so only the missing opt-in refuses
      await frame.evaluate(sid => {
        const t = new URLSearchParams(location.search).get('dt');
        parent.postMessage({smesh: 'hello', token: t}, '*');
        parent.postMessage({smesh: 'goto-session', agent: 'claude', id: sid, token: t}, '*');
      }, SID);
      await assertNothingShown(before, fetched);
      assert.equal(await frame.evaluate(() => (window as any).caps), false);
    });

  test('a session request not sent by the pane frame is ignored', async () => {
    const doc = writeDoc(homeDir, 'p4b/goto/framed.html', ASKING_PAGE);
    const fetched = await showAskingDocument(doc);
    const before = await meshState();
    // A native activation in the focused frame leaves the sender as the only rejected condition.
    await postOnClick('[]', true);
    // the mesh window itself, with the frame's own token
    await page.evaluate(([selector, sid]) => {
      (window as any).caps = false;
      addEventListener('message', e => { if (e.data?.smesh === 'caps') (window as any).caps = true; });
      const t = (document.querySelector(selector!) as HTMLElement).dataset.token;
      window.postMessage({smesh: 'hello', token: t}, '*');
      window.postMessage({smesh: 'goto-session', agent: 'claude', id: sid, token: t}, '*');
    }, [PANE_FRAME, SID]);
    await assertNothingShown(before, fetched);
    assert.equal(await page.evaluate(() => (window as any).caps), false);
    assert.equal(await page.frameLocator(PANE_FRAME).locator('#caps').textContent(), '');
  });
});
