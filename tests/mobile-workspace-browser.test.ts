// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import type {Page} from 'playwright-core';
import {waitForTermFit} from './helpers/terminal-fit.ts';
import {frames, forget, recordInputFrames} from './phone-direct-line-lib.ts';
import {TerminalMesh, skip, withoutSince} from './terminal-browser-lib.ts';

declare const active: any;
declare const data: any;
declare const panes: any[];
declare const lineComposing: boolean;
declare function addPane(id: string): void;
declare function setActive(pane: unknown): void;
declare function openWeb(target: string): Promise<void>;
declare function refresh(): Promise<void>;

declare const phoneDrafts: Map<string, {text: string; start: number; end: number}>;
declare const data: {transport_session_listing?: unknown};
declare function restorePhoneLine(): void;
declare function addPane(id: null): void;
declare function closePane(pane: unknown): void;

test('a scoped omission keeps a phone draft editable until exact revocation', {skip}, async () => {
  const mesh = new TerminalMesh();
  try {
    await mesh.start();
    await mesh.newShell('mobile-b');
    const page = await mesh.openPage('mobile-b', PHONE, recordInputFrames, undefined, {phone: true});
    assert.deepEqual(await page.evaluate(() => {
      const key = JSON.stringify(['mobile-a', 123]);
      phoneDrafts.set(key, {text: 'first draft', start: 0, end: 0});
      const check = (created: number) => {
        // Restore reads the applied UI projection, not the raw inventory used as the next delta base.
        data.transport_session_listing = {version: 1, coverage: {kind: 'scoped', scope: 'b'},
          revoked: [{name: 'mobile-a', created}]};
        restorePhoneLine();
        return [phoneDrafts.has(key), document.querySelector<HTMLTextAreaElement>('#line-text')!.readOnly];
      };
      return [check(124), check(123)];
    }), [[true, false], [false, true]]);
  } finally { await mesh.stop(); }
});

const PHONE = {width: 390, height: 780};
const field = (page: Page) => page.locator('#line-text');
async function fits(page: Page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const box = await field(page).boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize()!.width &&
    box.y >= 0 && box.y + box.height <= page.viewportSize()!.height);
}
async function session(page: Page, name: string) {
  await page.locator('#btn-menu').click();
  await page.locator('[data-session-filter="all"]').click();
  await page.locator(`#list .item[data-id="${name}"]:not(.todo .item, .pin-row .item)`).click();
  await page.waitForFunction(name => active.id === name && active.conn?.terminal?.isOpen() && !active.conn.replaying, name);
}

test('phone terminal keys follow only the active agent’s observed question, with a manual override', {skip, timeout: 90000}, async () => {
  const mesh = new TerminalMesh();
  type Agent = {type: string; foreground: boolean; status: string; waiting_for: string | null; since?: number};
  const question: Agent = {type: 'claude', foreground: true, status: 'waiting', waiting_for: 'input needed', since: 1790000000};
  const ordinary: Agent = {...question, status: 'busy', waiting_for: null};
  const nextQuestion = {...question, since: 1790000001};
  let agent: Agent | null = ordinary;
  let hook: {type: string; received: number} | null = null;
  let loading = false, unavailable = false, revision = 0;
  try {
    await mesh.start();
    await mesh.newShell('asking');
    await mesh.newShell('other');
    const page = await mesh.openPage('asking', PHONE, recordInputFrames, undefined, {phone: true, routes: async page => {
      await page.route('**/api/sessions*', async route => {
        if (unavailable) return route.fulfill({status: 503, body: 'Unavailable'});
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json();
        for (const row of listing.mesh ?? []) {
          if (row.id === 'asking') {
            row.agent = agent;
            row.hook = hook;
            if (loading) row.ready = false;
          }
          if (row.id === 'other') row.agent = ordinary;
        }
        listing.keybarRevision = revision;
        await route.fulfill({response, json: listing});
      });
    }});
    const keys = page.locator('#keys'), toggle = page.locator('#line-keys');
    async function visible(open: boolean) {
      await keys.waitFor({state: open ? 'visible' : 'hidden'});
      assert.equal(await toggle.getAttribute('aria-expanded'), String(open));
    }
    async function update(next: Agent | null, open: boolean, pending = false) {
      agent = next; loading = pending; revision++;
      await page.evaluate(() => refresh());
      await page.waitForFunction(revision => data.keybarRevision === revision, revision);
      await visible(open);
    }

    await visible(false);
    await field(page).fill('draft ');
    await field(page).press('End');
    await forget(page);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.imeSetComposition', {text: '漢', selectionStart: 1, selectionEnd: 1});
      await page.waitForFunction(() => lineComposing);
      await update(question, true);
      assert.equal(await field(page).inputValue(), 'draft 漢');
      assert.equal(await page.evaluate(() => lineComposing && document.activeElement?.id === 'line-text'), true);
      await cdp.send('Input.insertText', {text: '漢'});
      await page.waitForFunction(() => !lineComposing);
    } finally { await cdp.detach(); }
    await keys.locator('[data-k="down"]').tap();
    await page.waitForFunction(() => window.__input.length === 1);
    assert.deepEqual(await frames(page), ['\x1b[B']);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'line-text');
    assert.equal(await field(page).inputValue(), 'draft 漢');

    await toggle.tap(); // a user may dismiss the automatic bar for the current question
    await visible(false);
    await update(question, false);
    unavailable = true;
    await page.evaluate(() => refresh());
    await visible(false);
    unavailable = false;
    await update(question, false); // a failed poll has not established that the dismissed wait ended
    await update(question, false, true);
    await update(question, false); // an undescribed row has not ended it either
    await update(nextQuestion, true); // a new wait may start between two observations
    await toggle.tap();
    await update(nextQuestion, false);
    await update(ordinary, false);
    await update(question, true);
    await update({...question, waiting_for: 'permission prompt'}, false);
    await update({...question, type: 'agy', waiting_for: null}, false);
    await update({...question, foreground: false}, false);
    await update({...ordinary, type: 'codex', status: 'idle'}, false);
    await update(null, false);
    await toggle.tap(); // unsupported agents and shells retain immediate manual access
    await visible(true);
    await update(ordinary, true);
    await toggle.tap();
    await visible(false);

    await update(question, true);
    await update(question, false, true); // an undescribed row cannot assert a live question
    await update(question, true);
    unavailable = true;
    await page.evaluate(() => refresh());
    await visible(false); // a former question is not fresh evidence after a failed listing
    await toggle.tap();
    await visible(true);
    await toggle.tap();
    unavailable = false;
    await update(question, false); // closing while the listing was unavailable dismisses this wait
    await update(question, false);
    await update(nextQuestion, true);
    await toggle.tap();
    await update(nextQuestion, false);
    await toggle.tap(); // manually opening clears that dismissal
    await visible(true);
    await update(nextQuestion, true);
    await update(ordinary, true);
    await toggle.tap();
    await visible(false);

    unavailable = true;
    await page.evaluate(() => refresh());
    await toggle.tap();
    await visible(true);
    await toggle.tap();
    unavailable = false;
    await update(question, false); // a newly reported question after an unknown close is also dismissed
    await update(ordinary, false);

    const hookQuestion = {...question, type: 'vibe', since: undefined};
    hook = {type: 'waiting_question', received: 1790000010};
    await update(hookQuestion, true);
    await toggle.tap();
    await update(hookQuestion, false);
    hook = {...hook, received: 1790000011};
    await update(hookQuestion, true);
    hook = null;
    await update(ordinary, false);
    await update(hookQuestion, true);
    await toggle.tap();
    await update(hookQuestion, false); // an unidentifiable wait remains dismissed until known false
    await update(ordinary, false);
    await update(hookQuestion, true);
    await update(ordinary, false);
    await update(question, true);
    await session(page, 'other'); // even while another terminal still reports a question
    await visible(false);
    await toggle.tap();
    await visible(true);
    await session(page, 'asking');
    await visible(true);
    assert.equal(await field(page).inputValue(), 'draft 漢');
    await update(ordinary, false); // the other terminal's manual choice did not carry over
    assert.equal(await field(page).inputValue(), 'draft 漢');
    await toggle.tap();
    await visible(true);
    await page.evaluate(() => active.attach(active.id)); // replacing the connection resets its manual choice
    await page.waitForFunction(() => active.conn?.terminal?.isOpen() && !active.conn.replaying);
    await visible(false);

    await update(question, true);
    await page.evaluate(() => addPane('other'));
    await page.waitForFunction(() => active.id === 'other' && panes.length === 2 &&
      panes.every(pane => pane.conn?.terminal?.isOpen() && !pane.conn.replaying));
    await visible(false);
    await toggle.tap();
    await visible(true);
    const switched = await page.evaluate(() => {
      const strip = document.querySelector<HTMLElement>('#keys')!;
      strip.scrollLeft = strip.scrollWidth;
      const before = strip.scrollLeft;
      const next = panes.find(pane => pane.id === 'asking');
      // Selecting the attached question pane leaves the strip displayed throughout the switch.
      setActive(next);
      return {before, after: strip.scrollLeft, open: !strip.hidden && strip.classList.contains('keys-requested'),
        samePane: active === next, interruptLeft: strip.querySelector('[data-k="cc"]')!.getBoundingClientRect().left,
        width: innerWidth};
    });
    assert.ok(switched.before > 0);
    assert.equal(switched.samePane, true);
    assert.equal(switched.open, true);
    assert.equal(switched.after, 0, 'switching directly to a question resets the visible strip');
    assert.ok(switched.interruptLeft >= switched.width, 'the interrupt segment is offscreen on the new terminal');
    await page.context().close();
  } finally { await mesh.stop(); }
});

test('a listing in flight across an offline/online boundary cannot reopen the phone key bar', {skip, timeout: 90000}, async () => {
  const mesh = new TerminalMesh();
  const question = {type: 'claude', foreground: true, status: 'waiting', waiting_for: 'input needed'};
  function hold(revision: number) {
    let seen!: () => void, release!: () => void;
    const intercepted = new Promise<void>(resolve => { seen = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    return {revision, intercepted, seen, gate, release};
  }
  const old = hold(1), fresh = hold(2);
  const pending: ReturnType<typeof hold>[] = [];
  try {
    await mesh.start();
    await mesh.newShell('network-question');
    const page = await mesh.openPage('network-question', PHONE, undefined, undefined, {phone: true, routes: async page => {
      await page.route('**/api/sessions*', async route => {
        const held = pending.shift();
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json();
        for (const row of listing.mesh ?? []) if (row.id === 'network-question') row.agent = held
          ? question : {...question, status: 'busy', waiting_for: null};
        listing.keybarRevision = held?.revision ?? 0;
        if (held) { held.seen(); await held.gate; }
        await route.fulfill({response, json: listing});
      });
    }});
    const keys = page.locator('#keys'), toggle = page.locator('#line-keys');
    assert.equal(await keys.isVisible(), false);
    pending.push(old, fresh);
    await page.evaluate(() => { void refresh(); });
    await old.intercepted;
    // Leave the actual network up so the pre-boundary HTTP response can still arrive.
    // The online event requests a refresh behind the single request already in flight.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
    });
    old.release();
    await fresh.intercepted;
    await page.waitForFunction(() => data.keybarRevision === 1 && data.mesh.some((row: any) =>
      row.id === 'network-question' && row.ready !== false && row.agent?.status === 'waiting' &&
      row.agent?.waiting_for === 'input needed'));
    assert.equal(await keys.isVisible(), false, 'the previous network epoch cannot establish a fresh question');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    fresh.release();
    await page.waitForFunction(() => data.keybarRevision === 2);
    await keys.waitFor({state: 'visible'});
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await page.context().close();
  } finally { old.release(); fresh.release(); await mesh.stop(); }
});

test('phone navigation preserves IME, independent drafts and scroll, and fits the keyboard viewport', {skip, timeout: 90000}, async () => {
  const mesh = new TerminalMesh();
  try {
    await mesh.start();
    await mesh.newShell('mobile-a');
    await mesh.newShell('mobile-b');
    const page = await mesh.openPage('mobile-a', PHONE, recordInputFrames, undefined, {phone: true});
    await fits(page);
    assert.equal(await page.locator('#keys').isVisible(), false);
    await page.locator('#line-keys').click();
    assert.equal(await page.locator('#keys').isVisible(), true);
    await page.locator('#keys [data-k="ctrl"]').click();
    assert.equal(await page.locator('#keys [data-k="ctrl"]').evaluate(el => el.classList.contains('on')), true);
    await page.locator('#line-keys').click();
    assert.equal(await page.locator('#keys').isVisible(), false);
    assert.equal(await page.locator('#keys [data-k="ctrl"]').evaluate(el => el.classList.contains('on')), false);
    await field(page).fill('draft ');
    await field(page).press('End');
    await forget(page);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.imeSetComposition', {text: '漢', selectionStart: 1, selectionEnd: 1});
      await page.waitForFunction(() => lineComposing);
      assert.equal(await field(page).inputValue(), 'draft 漢');
      await page.locator('#btn-menu').tap();
      assert.equal(await page.locator('#side').evaluate(el => Math.round(el.getBoundingClientRect().width)), 390);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !lineComposing);
      assert.equal(await field(page).inputValue(), 'draft 漢');
    } finally { await cdp.detach(); }
    await page.locator('#btn-mobile-panels').click();
    await page.keyboard.press('Escape');
    assert.equal(await field(page).inputValue(), 'draft 漢');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-mobile-panels');
    assert.ok(!(await frames(page)).join('').includes('draft'));
    await session(page, 'mobile-b');
    assert.equal(await field(page).inputValue(), '');
    await field(page).fill('draft B');
    await session(page, 'mobile-a');
    assert.equal(await field(page).inputValue(), 'draft 漢');
    await session(page, 'mobile-b');
    assert.equal(await field(page).inputValue(), 'draft B');
    await session(page, 'mobile-a');
    await field(page).focus();
    await page.setViewportSize({width: 390, height: 390});
    await fits(page);
    assert.equal(await field(page).inputValue(), 'draft 漢');
    await page.setViewportSize({width: 320, height: 780});
    await fits(page);
    await waitForTermFit(page);
    await page.evaluate(() => new Promise<void>(resolve => active.term.write(
      Array.from({length: 160}, (_, i) => `scroll ${i}\r\n`).join(''), resolve)));
    await page.locator('.pane.active .term').hover();
    await page.mouse.wheel(0, -400);
    await page.waitForFunction(() => !active.conn.followOutput && active.term.buffer.active.viewportY < active.term.buffer.active.baseY);
    // Record the baseline only once the wheel and xterm agree on the visible row.
    await waitForTermFit(page);
    const {oldScroll, baseY, followOutput} = await page.evaluate(() => ({
      oldScroll: active.term.buffer.active.viewportY,
      baseY: active.term.buffer.active.baseY,
      followOutput: active.conn.followOutput,
    }));
    assert.equal(followOutput, false);
    assert.ok(oldScroll < baseY);
    await page.locator('#btn-menu').click();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => active.term.buffer.active.viewportY), oldScroll);
    // Open a separate panel through the Panels entry so its document and the live
    // terminal keep their individual scroll positions when switching between them.
    await page.locator('#btn-mobile-panels').click();
    await page.locator('#mobile-add-panel').click();
    const target = path.join(mesh.home, 'mobile-document.html');
    fs.writeFileSync(target, '<!doctype html><html><body style="height:2400px"><input id="doc-input">Document</body></html>');
    await page.evaluate(target => openWeb(target), target);
    const doc = page.frameLocator('.pane.active iframe:not([hidden])');
    await doc.locator('body').waitFor();
    await doc.locator('#doc-input').fill('document draft');
    // Let Chromium paint the scrolled iframe before hiding it behind the terminal.
    assert.equal(await doc.locator('body').evaluate(() => new Promise<number>(resolve => {
      window.scrollTo(0, 400);
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.scrollY)));
    })), 400);
    const frame = await doc.owner().elementHandle();
    assert.ok(frame);
    await page.locator('#btn-mobile-panels').click();
    await page.locator('#mobile-panels-list .mobile-panel-row > button:first-child').filter({hasText: 'mobile-a'}).click();
    assert.equal(await field(page).inputValue(), 'draft 漢');
    // setActive restores the draft synchronously and the reader on the next frame.
    // Wait for stable geometry and scroll agreement independently of the expected row.
    const onReturn = await page.evaluate(() => active.term.buffer.active.viewportY);
    await waitForTermFit(page);
    const settled = await page.evaluate(() => ({
      row: active.term.buffer.active.viewportY,
      baseY: active.term.buffer.active.baseY,
      marker: active.conn?.preserveViewport?.marker?.line ?? null,
      followOutput: active.conn?.followOutput,
    }));
    assert.equal(settled.row, oldScroll, JSON.stringify({oldScroll, onReturn, settled}));
    // Chromium can discard the scroll offset when a hidden frame loses its layout box.
    const checkBackground = async () => assert.deepEqual(await frame.evaluate(el => {
      const current = document.activeElement;
      el.focus({preventScroll: true});
      const box = el.getBoundingClientRect();
      return [box.height > 0 && box.width > 0, getComputedStyle(el).visibility,
        document.activeElement === current,
        document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== el];
    }), [true, 'hidden', true, true]);
    await checkBackground();
    await page.locator('#btn-mobile-panels').click();
    await page.locator('#mobile-panels-list .mobile-panel-row > button:first-child').filter({hasText: 'mobile-document.html'}).click();
    assert.equal(await doc.locator('body').evaluate(() => window.scrollY), 400);
    // Both adding and closing a separate tab must leave this already-loaded
    // iframe's document connected. A reparented iframe would reset its input.
    await page.locator('#btn-mobile-panels').click();
    await page.locator('#mobile-add-panel').click();
    await page.locator('#btn-mobile-panels').click();
    await page.locator('#mobile-panels-list .mobile-panel-row > button:first-child').filter({hasText: 'mobile-document.html'}).click();
    assert.equal(await doc.locator('body').evaluate(() => window.scrollY), 400);
    assert.equal(await doc.locator('#doc-input').inputValue(), 'document draft');
    await page.locator('#btn-mobile-panels').click();
    await page.locator('#mobile-panels-list .mobile-panel-row > button:last-child').last().click();
    await page.keyboard.press('Escape');
    assert.equal(await doc.locator('body').evaluate(() => window.scrollY), 400);
    assert.equal(await doc.locator('#doc-input').inputValue(), 'document draft');
    // A separate workspace group hides the frame's ancestors as well as the pane.
    await page.evaluate(() => { addPane(null); });
    assert.equal(await page.locator('.workspace-group').count(), 2);
    await checkBackground();
    await page.evaluate(() => closePane(active));
    assert.equal(await doc.locator('body').evaluate(() => window.scrollY), 400);
    assert.equal(await doc.locator('#doc-input').inputValue(), 'document draft');
    // The short landscape drawer retains secondary account/device controls.
    await page.setViewportSize({width: 667, height: 375});
    await page.locator('#btn-menu').click();
    await page.locator('#btn-push').evaluate(el => { (el as HTMLElement).hidden = false; });
    for (const selector of ['#lang-select', '#theme-select', '#btn-reload', '#btn-push', '[popovertarget="logout-pop"]']) {
      const control = page.locator(selector);
      await control.scrollIntoViewIfNeeded();
      assert.equal(await control.evaluate(el => {
        const box = el.getBoundingClientRect();
        const target = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return !!target && (target === el || el.contains(target));
      }), true, selector);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(!(await frames(page)).join('').includes('draft'));
    await page.context().close();
  } finally { await mesh.stop(); }
});

test('phone decisions are counted, filterable, and can be reopened immediately after Later', {skip, timeout: 90000}, async () => {
  const mesh = new TerminalMesh();
  try {
    await mesh.start();
    for (const name of ['mobile-current', 'mobile-waiting', 'mobile-unread']) await mesh.newShell(name);
    let answered = 0;
    const page = await mesh.openPage('mobile-current', PHONE, undefined, undefined, {phone: true, routes: async page => {
      // Keep the synthetic approvals in the legacy inventory projection.
      await page.routeWebSocket('**/ws/control/events', socket => socket.close());
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json();
        const source = listing.mesh?.find((row: any) => row.id === 'mobile-current');
        if (source) {
          const actor = {id: source.name, created: source.created, agent: 'codex'};
          listing.sessionRequests = [{id: 'request-demo', state: 'pending', action: 'restart', source: actor}];
          listing.agentMailConsent = [{id: 'message-demo', state: 'pending', message_id: 'message-1', source: actor, target: actor}];
          listing.forgeWatchRequests = [{id: 'a'.repeat(32), state: 'pending', recipient: actor, request: 'https://github.com/example/project/pull/7', host: 'github.com', repository: 'example/project', number: 7, created: source.created}];
        }
        for (const row of listing.mesh ?? []) {
          if (row.id === 'mobile-waiting') row.agent = {type: 'codex', status: 'waiting', since: listing.now, updated: listing.now};
          if (row.id === 'mobile-unread') row.agent = {type: 'codex', status: 'idle', updated: listing.now + 600};
        }
        await route.fulfill({response, json: listing});
      });
      await page.route('**/api/**/decision', route => { answered++; return route.fulfill({json: {ok: true}}); });
    }});
    await page.evaluate(() => refresh());
    await page.waitForFunction(() => document.querySelector('#btn-menu')?.getAttribute('data-badge') === '4');
    assert.equal(await page.locator('dialog[open]').count(), 0, 'pending requests do not steal the phone workspace');
    await page.locator('#btn-menu').click();
    await page.locator('[data-session-filter="decisions"]').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#list [data-mobile-decision]').count(), 3);
    assert.equal(await page.locator('#list [data-id="mobile-waiting"]').count(), 1);
    assert.equal(await page.locator('#list [data-id="mobile-unread"]').count(), 0);
    for (const [kind, dialog] of [['session','dlg-session-request'], ['mail','dlg-agent-mail-consent'], ['forge','dlg-forge-watch-request']]) {
      const button = page.locator(`[data-mobile-decision="${kind}"]`);
      await button.focus();
      await page.keyboard.press('Enter');
      await page.locator(`#${dialog}[open]`).waitFor();
      await page.locator(`#${dialog} button[value="later"]`).focus();
      await page.keyboard.press('Enter');
      await page.locator(`#${dialog}[open]`).waitFor({state: 'hidden'});
      assert.equal(await button.isVisible(), true);
      assert.equal(await button.evaluate(el => document.activeElement === el), true, 'Later returns focus to the pending decision');
      await button.click();
      await page.locator(`#${dialog}[open]`).waitFor();
      await page.keyboard.press('Escape');
    }
    assert.equal(answered, 0);
    await page.locator('[data-session-filter="unread"]').click();
    assert.equal(await page.locator('#list [data-id="mobile-unread"]').count(), 1);
    assert.equal(await page.locator('#list [data-id="mobile-waiting"]').count(), 0);
    await page.locator('[data-session-filter="all"]').click();
    assert.equal(await page.locator('#list [data-id="mobile-current"][aria-current="true"]').count(), 1);
    await page.locator('#filter').fill('mobile-unread');
    assert.equal(await page.locator('#list [data-id="mobile-current"]').count(), 0);
    await page.context().close();
  } finally { await mesh.stop(); }
});
