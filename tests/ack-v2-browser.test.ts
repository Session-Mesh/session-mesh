// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import {TerminalMesh, skip, withoutSince} from './terminal-browser-lib.ts';

declare const find: (name: string) => {created: number; provisional: boolean; pty_capabilities: string[]};
declare const syncPanesWithListing: (observed: boolean) => void;
declare function saveRecoveredLine(): void;
declare const cdlg: HTMLDialogElement;
declare const dictation: {session(name: string, created: number): {text: string; edit(text: string): void}};
declare function restoreSavedLine(pane: typeof active): void;
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: {
  conn: {terminal: object} | null;
  inputAck: {state: string; pendingBytes: number; binding: {slot: number; generation: number} | null};
  inputLease: {dirty: boolean};
  show: (name: string) => void;
  send: (text: string) => void;
  el: HTMLElement;
};
declare global {
  // eslint-disable-next-line no-var
  var __v2Sockets: {url: string; announce(cap?: object): void; boundAndReplay(): void; receipt(ack: object): void; close(): void}[];
  // Number of upcoming upgrades refused before the socket opens.
  var __v2FailBeforeOpen: number;
  // eslint-disable-next-line no-var
  var __v2Frames: {url: string; kind: 'binary' | 'control'; data: string | number[]}[];
}

const mesh = new TerminalMesh({EIO_BACKEND: 'posix'});
const viewport = {width: 1200, height: 720};
const installFakeBridge = () => {
  window.__v2Sockets = [];
  window.__v2Frames = [];
  window.__v2FailBeforeOpen = 0;
  const RealSocket = WebSocket;
  class BridgeSocket {
    static OPEN = RealSocket.OPEN;
    static CLOSED = RealSocket.CLOSED;
    url: string;
    readyState = 0;
    binaryType = 'blob';
    onopen: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      window.__v2Sockets.push(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        if (window.__v2FailBeforeOpen > 0) {
          window.__v2FailBeforeOpen--;
          this.close();
          return;
        }
        this.readyState = RealSocket.OPEN;
        this.onopen?.(new Event('open'));
      }, 0);
    }
    announce(cap: object = {t: 'input_capability', version: 2, supported: true,
      created: Number(new URL(this.url).searchParams.get('input_ack_created')), slot: 4, generation: 17,
      actor_nonce: '0123456789abcdef0123456789abcdef'}) {
      this.onmessage?.(new MessageEvent('message', {data: JSON.stringify(cap)}));
      this.boundAndReplay();
    }
    boundAndReplay() {
      if (this.readyState === RealSocket.OPEN) {
        const created = Number(new URL(this.url).searchParams.get('created'));
        const name = decodeURIComponent(new URL(this.url).pathname.split('/').at(-1)!);
        this.onmessage?.(new MessageEvent('message', {data: JSON.stringify({t: 'bound', name, created})}));
        this.onmessage?.(new MessageEvent('message', {data: new Uint8Array().buffer}));
      }
    }
    receipt(ack: object) {
      this.onmessage?.(new MessageEvent('message', {data: JSON.stringify({t: 'input_ack',
        version: 2, ...ack})}));
    }
    send(data: string | Uint8Array) {
      window.__v2Frames.push({url: this.url, kind: typeof data === 'string' ? 'control' : 'binary',
        data: typeof data === 'string' ? data : [...data]});
    }
    close() {
      if (this.readyState === RealSocket.CLOSED) return;
      this.readyState = RealSocket.CLOSED;
      this.onclose?.(new CloseEvent('close'));
    }
  }
  // The page's other sockets still use the real implementation.
  window.WebSocket = class extends BridgeSocket {
    constructor(url: string) {
      if (!url.includes('/ws/')) return new RealSocket(url) as unknown as InstanceType<typeof BridgeSocket>;
      super(url);
    }
  } as unknown as typeof WebSocket;
};

describe('v2 ACK browser binding against a fake bridge and real Chromium', {skip}, () => {
  before(async () => { await mesh.start(); await mesh.newShell('v2-terminal'); });
  after(() => mesh.stop());
  const open = (phone = false) => mesh.signIn(phone ? {width: 390, height: 780} : viewport, installFakeBridge, undefined, {phone, routes: async page => {
    await page.route('**/api/sessions*', async route => {
      try {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json() as {mesh: {name: string; pty_capabilities?: string[]}[]};
        for (const row of listing.mesh) if (row.name === 'v2-terminal')
          row.pty_capabilities = ['acknowledged_input_v1', 'acknowledged_input_v2'];
        await route.fulfill({response, json: listing});
      } catch { /* Closing the isolated page cancels a concurrent refresh. */ }
    });
  }});

  test('v2 wins, gates I/H before capability, drops unadmitted input and resumes exact binding for its late receipt', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    const first = await page.evaluate(() => window.__v2Sockets.at(-1)!.url);
    assert.match(first, /input_ack=2&input_ack_mode=new&input_ack_created=/);
    assert.doesNotMatch(first, /input_ack_(?:slot|generation|id)=/);
    await page.evaluate(() => active.send('RETAINED-BEFORE-CAP'));
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 19);
    assert.equal(await page.evaluate(() => active.inputLease.dirty), false,
      'unadmitted v2 bytes are not an already-sent dirty draft');
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f =>
      f.kind === 'binary' || JSON.parse(f.data as string).t === 'h')), []);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.waitForFunction(() => active.inputAck?.binding?.generation === 17);
    // Unadmitted bytes are dropped by itself once the actor is bound: never sent, no panel.
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.match(await page.locator('#flash').textContent() ?? '', /was not sent/);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f =>
      f.kind === 'control' && JSON.parse(f.data as string).t === 'h').map(f => JSON.parse(f.data as string))),
    [{t: 'h', slot: 4, generation: 17, dirty: false}]);
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary')), []);
    await page.evaluate(() => active.send('RETAINED-BEFORE-CAP'));
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f =>
      f.kind === 'control' && JSON.parse(f.data as string).t === 'h').map(f => JSON.parse(f.data as string))),
    [{t: 'h', slot: 4, generation: 17, dirty: false},
      {t: 'h', slot: 4, generation: 17, dirty: true}]);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    await page.waitForFunction(() => window.__v2Sockets.length >= 2);
    const resumed = await page.evaluate(() => window.__v2Sockets.at(-1)!.url);
    assert.match(resumed, /input_ack=2&input_ack_mode=resume&input_ack_created=.*&input_ack_slot=4&input_ack_generation=17&input_ack_nonce=0123456789abcdef0123456789abcdef/);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    assert.equal(await page.evaluate(() => active.inputAck?.state), 'uncertain');
    await page.evaluate(() => window.__v2Sockets.at(-1)!.receipt({
      input_ack: true, seq: 1, created: localTerminalSockets.get(active.conn!.terminal).url &&
        Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created')), slot: 4, generation: 18,
    }));
    assert.equal(await page.evaluate(() => active.inputAck?.pendingBytes), 19);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.receipt({
      input_ack: true, seq: 1, created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created')),
      slot: 4, generation: 17,
    }));
    assert.equal(await page.evaluate(() => active.inputAck?.pendingBytes), 0);
    assert.equal(await page.evaluate(() => active.inputLease.dirty), true);
    await page.evaluate(() => active.send('\r'));
    await page.evaluate(() => window.__v2Sockets.at(-1)!.receipt({
      input_ack: true, seq: 2, created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created')),
      slot: 4, generation: 17,
    }));
    assert.equal(await page.evaluate(() => active.inputLease.dirty), false);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f =>
      f.kind === 'control' && JSON.parse(f.data as string).t === 'h').some(f =>
        JSON.parse(f.data as string).dirty === false && f.url.includes('input_ack_mode=resume'))), true);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('a refused first capability drops the unadmitted copy without I/H and opens one fresh actor', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => {
      active.send('NEVER-ADMITTED');
      window.__v2Sockets.at(-1)!.announce({t: 'input_capability', version: 2,
        supported: false, created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created'))});
      window.__v2Sockets.at(-1)!.close();
    });
    // The refused actor's unadmitted copy is dropped and one fresh v2 actor opens by itself.
    await page.waitForFunction(() => window.__v2Sockets.length === 2);
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack=2&input_ack_mode=new/);
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 0);
    assert.match(await page.locator('#flash').textContent() ?? '', /was not sent/);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce({t: 'input_capability', version: 2,
      supported: false, created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created'))}));
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 2, 'a second refusal opens no further actor');
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary')), []);
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f =>
      f.kind === 'control' && JSON.parse(f.data as string).t === 'h')), []);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('missing actor nonce fails closed and never silently falls back to v1 or raw', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => {
      active.send('NOT-SENT');
      window.__v2Sockets.at(-1)!.announce({t: 'input_capability', version: 2, supported: true,
        created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created')),
        slot: 4, generation: 17});
      window.__v2Sockets.at(-1)!.close();
    });
    await page.waitForFunction(() => window.__v2Sockets.length === 2);
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack=2&input_ack_mode=new/,
      'the fresh actor is v2 again, never v1 or raw');
    assert.equal(await page.evaluate(() => active.inputAck?.binding), null);
    assert.equal(await page.evaluate(() => active.inputAck?.pendingBytes), 0);
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary')), []);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('a colliding slot and generation with a different nonce cannot resume old input', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.waitForFunction(() => active.inputAck?.binding?.generation === 17);
    await page.evaluate(() => active.send('OLD-QUEUE'));
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    await page.waitForFunction(() => window.__v2Sockets.length === 2);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce({
      t: 'input_capability', version: 2, supported: true,
      created: Number(new URL(window.__v2Sockets.at(-1)!.url).searchParams.get('input_ack_created')),
      slot: 4, generation: 17, actor_nonce: 'ffffffffffffffffffffffffffffffff',
    }));
    // The old actor is blocked; its uncertain copy is dropped and a fresh actor opens.
    await page.waitForFunction(() => window.__v2Sockets.length === 3);
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack=2&input_ack_mode=new/);
    assert.equal(await page.evaluate(() => active.inputAck?.pendingBytes), 0);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1,
      'the old input is never replayed');
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('refused v2 resume of an ACKed partial draft opens a fresh input binding only when typing again', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.waitForFunction(() => active.inputAck?.binding?.generation === 17);
    await page.evaluate(() => active.send('PARTIAL'));
    await page.evaluate(() => window.__v2Sockets.at(-1)!.receipt({
      input_ack: true, seq: 1, created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created')),
      slot: 4, generation: 17,
    }));
    assert.deepEqual(await page.evaluate(() => [active.inputAck.pendingBytes, active.inputLease.dirty]), [0, true]);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    await page.waitForFunction(() => window.__v2Sockets.length === 2);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce({
      t: 'input_capability', version: 2, supported: false,
      created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created')),
    }));
    await page.waitForFunction(() => active.inputAck?.state === 'halted');
    const clean = () => page.evaluate(() => window.__v2Frames.filter(frame =>
      frame.kind === 'control' && JSON.parse(frame.data as string).t === 'h' &&
      JSON.parse(frame.data as string).dirty === false).length);
    const before = await clean();
    assert.equal(await page.evaluate(() => reloadHolds().some(h => h.kind === 'input-draft')), true);
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 2, 'a refused resume does not reattach by itself');
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.equal(await page.evaluate(() => active.inputLease.dirty), true);
    assert.equal(await clean(), before, 'a refused resume cannot clean the old actor');
    // Typing again opens a fresh actor; the key itself is not sent.
    await page.evaluate(() => active.send('x'));
    await page.waitForFunction(() => window.__v2Sockets.length === 3);
    assert.deepEqual(dialogs, []);
    // Against a host that refuses again, repeated keys do not reattach on every key.
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce({t: 'input_capability', version: 2,
      supported: false, created: Number(new URL(window.__v2Sockets.at(-1)!.url).searchParams.get('input_ack_created'))}));
    await page.waitForFunction(() => active.inputAck?.state === 'halted');
    for (const key of ['a', 'b', 'c', 'd', 'e']) await page.evaluate(k => active.send(k), key);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 3, 'typing again is throttled');
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack=2&input_ack_mode=new/);
    assert.equal(await clean(), before, 'an explicit fresh actor cannot release the old native lease');
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce({
      t: 'input_capability', version: 2, supported: true,
      created: Number(new URL(window.__v2Sockets.at(-1)!.url).searchParams.get('input_ack_created')),
      slot: 5, generation: 1, actor_nonce: 'ffffffffffffffffffffffffffffffff',
    }));
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(frame =>
      frame.url.includes('input_ack_mode=resume') && frame.kind === 'control' &&
      JSON.parse(frame.data as string).t === 'h' &&
      JSON.parse(frame.data as string).dirty === false).length), 0,
    'the fresh actor must never clean the refused resume binding');
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('a retained actor refused before capability drops its uncertain copy and reattaches once as a new actor', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => active.send('UNCERTAIN'));
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 9);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    await page.waitForFunction(() => window.__v2Sockets.length === 2);
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack_mode=resume/);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    // The refused actor's uncertain copy is dropped; one fresh actor opens, never a resume.
    await page.waitForFunction(() => window.__v2Sockets.length === 3);
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack_mode=new/);
    await page.waitForTimeout(2000);
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 3, 'no further reattachment');
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 0);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1,
      'the uncertain frame was not replayed');
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('a second refused actor within the reconnect throttle reattaches once the throttle ends, never sooner', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => active.send('FIRST'));
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    await page.waitForFunction(() => window.__v2Sockets.length === 2);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    // First refusal: one fresh actor opens by itself.
    await page.waitForFunction(() => window.__v2Sockets.length === 3 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    const reattachedAt = Date.now();
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => active.send('SECOND'));
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    await page.waitForFunction(() => window.__v2Sockets.length === 4);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.close());
    // Second refusal within the throttle: no immediate reattachment, but one when the throttle ends.
    await page.waitForFunction(() => active.inputAck?.state === 'halted' && active.inputAck.pendingBytes === 0);
    if (Date.now() - reattachedAt < 4000)
      assert.equal(await page.evaluate(() => window.__v2Sockets.length), 4, 'not reattached within the throttle');
    await page.waitForFunction(() => window.__v2Sockets.length === 5 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN,
      undefined, {timeout: 9000});
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack_mode=new/);
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 5, 'exactly one further reattachment');
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 2,
      'neither uncertain frame was replayed');
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('one failed upgrade after an outage can recover without replaying uncertain input', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => { active.send('UNCERTAIN'); window.__v2FailBeforeOpen = 1;
      window.__v2Sockets.at(-1)!.close(); });
    await page.waitForFunction(() => window.__v2Sockets.length === 3 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    assert.equal(await page.evaluate(() => active.inputAck.state), 'uncertain');
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 9);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('repeated rejected upgrades stop after the bounded healthy-server retry', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => { active.send('UNCERTAIN'); window.__v2FailBeforeOpen = 2;
      window.__v2Sockets.at(-1)!.close(); });
    await page.waitForFunction(() => window.__v2Sockets.length === 3);
    await page.waitForTimeout(2500);
    // After the bounded retry the copy is dropped and one fresh actor opens; nothing is resumed.
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 4);
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack_mode=new/);
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 0);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('a clean actor whose resume is refused twice reattaches once as a new actor instead of stalling', async () => {
    // The host refuses a resume while it still holds the previous attachment, for instance after a
    // network change it has not noticed yet. Nothing is retained, so the pane must not stay
    // without output until a reload.
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.waitForFunction(() => active.inputAck?.binding?.generation === 17);
    await page.evaluate(() => { window.__v2FailBeforeOpen = 2; window.__v2Sockets.at(-1)!.close(); });
    await page.waitForFunction(() => window.__v2Sockets.length === 3);
    assert.match(await page.evaluate(() => window.__v2Sockets[1].url), /input_ack_mode=resume/);
    assert.match(await page.evaluate(() => window.__v2Sockets[2].url), /input_ack_mode=resume/);
    await page.waitForFunction(() => window.__v2Sockets.length === 4 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN,
      undefined, {timeout: 9000});
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack_mode=new/);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce({t: 'input_capability', version: 2,
      supported: true, created: Number(new URL(window.__v2Sockets.at(-1)!.url).searchParams.get('input_ack_created')),
      slot: 5, generation: 18, actor_nonce: 'ffffffffffffffffffffffffffffffff'}));
    await page.waitForFunction(() => active.inputAck?.binding?.generation === 18);
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 4, 'exactly one fresh actor');
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary')), []);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('an obsolete dirty draft is logged and forgotten while the current terminal has no ACK', async () => {
    await mesh.newShell('no-ack-terminal');
    const page = await open();
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch({url: withoutSince(route.request().url())});
      const listing = await response.json() as {mesh: {name: string; pty_capabilities?: string[]}[]};
      for (const row of listing.mesh) {
        if (row.name === 'v2-terminal') row.pty_capabilities = ['acknowledged_input_v1', 'acknowledged_input_v2'];
        if (row.name === 'no-ack-terminal') row.pty_capabilities = [];
      }
      await route.fulfill({response, json: listing});
    });
    await page.evaluate(() => refresh());
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => active.send('OLD-DRAFT'));
    await page.evaluate(() => window.__v2Sockets.at(-1)!.receipt({input_ack: true, seq: 1,
      created: Number(new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack_created')), slot: 4, generation: 17}));
    assert.equal(await page.evaluate(() => active.inputLease.dirty), true);
    await page.evaluate(() => (active as typeof active & {show(name: string): void}).show('no-ack-terminal'));
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN && !active.inputAck);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0,
      'a draft belonging to a different session is not shown in this session');
    await page.evaluate(() => (active as typeof active & {show(name: string): void}).show('v2-terminal'));
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    // Simulate a replacement of this same session whose host has no ACK.
    // The bridge is fake here; the real-host test covers actual reincarnation.
    await page.evaluate(() => {
      const session = find('v2-terminal');
      session.created += 1;
      session.provisional = false;
      session.pty_capabilities = [];
      syncPanesWithListing(true);
    });
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN && !active.inputAck);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('mesh-obsolete-input-log') || '[]')
      .some((entry: {name: string}) => entry.name === 'v2-terminal')), true);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  for (const scenario of ['desktop', 'desktop without ACK', 'phone', 'phone with a second replacement'] as const) test(`retained text from a previous incarnation is dropped without replay or panel (${scenario})`, async () => {
    const phone = scenario.startsWith('phone');
    const legacy = scenario === 'desktop without ACK';
    const page = await open(phone);
    if (phone) await page.locator('#btn-menu').click();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => active.send('RECOVER THIS TEXT'));
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1);
    if (phone) await page.locator('#line-text').fill('existing draft');
    const oldCreated = await page.evaluate(() => find('v2-terminal').created);
    let nextCreated = oldCreated + 1;
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch({url: withoutSince(route.request().url())});
      const listing = await response.json();
      const session = listing.mesh.find((row: {name: string}) => row.name === 'v2-terminal');
      session.created = nextCreated;
      session.pty_capabilities = legacy ? [] : ['acknowledged_input_v1', 'acknowledged_input_v2'];
      await route.fulfill({response, json: listing});
    });
    await page.evaluate(() => refresh());
    await page.waitForFunction(() => window.__v2Sockets.length >= 2 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(noAck => {
      const socket = window.__v2Sockets.at(-1)!;
      if (noAck) socket.boundAndReplay();
      else socket.announce();
    }, legacy);
    // The previous incarnation's copy is dropped by itself: never replayed, never imported, no panel.
    await page.waitForFunction(created =>
      !active.inputAcks.get(`v2-terminal\0${created}`)?.input.pendingBytes, oldCreated);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.equal(await page.locator('#dlg-compose').isVisible(), false);
    if (phone) {
      assert.equal(await page.locator('#line-text').inputValue(), 'existing draft', 'never overwrite existing text');
      await page.locator('#line-text').clear();
      assert.equal(await page.locator('#line-text').inputValue(), '', 'clearing the current editor never imports old input');
    }
    if (scenario === 'phone with a second replacement') {
      const sockets = await page.evaluate(() => window.__v2Sockets.length);
      nextCreated++;
      await page.evaluate(() => refresh());
      await page.waitForFunction(count => window.__v2Sockets.length > count && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN, sockets);
      await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
      assert.equal(await page.locator('#line-text').inputValue(), '');
      assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    }
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(frame => frame.kind === 'binary').length), 1,
      'the replacement never replays the previous input');
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('unsent input returns to the editor after the same terminal actor reconnects', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => {
      const socket = window.__v2Sockets.at(-1)!;
      socket.announce();
      socket.close();
      active.send('UNSENT TEXT');
    });
    await page.waitForFunction(() => window.__v2Sockets.length === 2 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.locator('#dlg-compose[open]').waitFor();
    assert.equal(await page.locator('#compose-text').inputValue(), 'UNSENT TEXT');
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 0);
    assert.equal(await page.evaluate(() => active.inputLease.dirty), true);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(frame => frame.kind === 'binary').length), 0);
    await page.locator('#compose-text').fill('');
    await page.evaluate(() => document.querySelector<HTMLDialogElement>('#dlg-compose')!.close());
    await page.waitForFunction(() => !active.inputLease.dirty);
    await page.context().close();
  });

  test('unsent input waits for a busy editor and is restored once it is free, never sent', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => {
      const socket = window.__v2Sockets.at(-1)!;
      socket.announce();
      socket.close();
      active.send('UNSENT TEXT');
    });
    await page.waitForFunction(() => window.__v2Sockets.length === 2 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    // The composer is already open on another text when the resumed actor is confirmed.
    await page.evaluate(() => {
      document.querySelector<HTMLTextAreaElement>('#compose-text')!.value = 'OTHER DRAFT';
      cdlg.showModal();
      window.__v2Sockets.at(-1)!.announce();
    });
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 11, 'the never-sent copy is kept');
    assert.equal(await page.locator('#compose-text').inputValue(), 'OTHER DRAFT', 'the other draft is untouched');
    assert.doesNotMatch(await page.locator('#flash').textContent() ?? '', /was not sent/);
    await page.evaluate(() => { document.querySelector<HTMLTextAreaElement>('#compose-text')!.value = ''; cdlg.close(); });
    await page.locator('#dlg-compose[open]').waitFor({timeout: 5000});
    assert.equal(await page.locator('#compose-text').inputValue(), 'UNSENT TEXT');
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 0);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(frame => frame.kind === 'binary').length), 0,
      'nothing was sent');
    assert.equal(await page.evaluate(() => (active as unknown as {retainedRetryTimer: unknown}).retainedRetryTimer), null,
      'no retry timer is left behind');
    await page.locator('#compose-text').fill('');
    await page.evaluate(() => cdlg.close());
    await page.waitForFunction(() => !active.inputLease.dirty);
    await page.context().close();
  });

  test('unsent input never asks to replace a different compose draft; it waits and is restored once the draft is gone', async () => {
    const page = await open();
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN && !!dictation);
    await page.evaluate(() => {
      const socket = window.__v2Sockets.at(-1)!;
      socket.announce();
      socket.close();
      active.send('UNSENT TEXT');
    });
    await page.waitForFunction(() => window.__v2Sockets.length === 2 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    // The terminal already has a different, unsent compose draft when the resumed actor is confirmed.
    await page.evaluate(() => {
      dictation.session(active.conn!.name, active.conn!.created).edit('OTHER DRAFT');
      window.__v2Sockets.at(-1)!.announce();
    });
    await page.waitForTimeout(2500);   // longer than two editor retries
    assert.deepEqual(dialogs, [], 'no confirmation is opened without a user action');
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 11, 'the never-sent copy is kept');
    assert.equal(await page.evaluate(() => dictation.session(active.conn!.name, active.conn!.created).text), 'OTHER DRAFT');
    await page.evaluate(() => dictation.session(active.conn!.name, active.conn!.created).edit(''));
    await page.locator('#dlg-compose[open]').waitFor({timeout: 5000});
    assert.equal(await page.locator('#compose-text').inputValue(), 'UNSENT TEXT');
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 0);
    assert.deepEqual(dialogs, []);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(frame => frame.kind === 'binary').length), 0,
      'nothing was sent');
    await page.locator('#compose-text').fill('');
    await page.evaluate(() => cdlg.close());
    await page.waitForFunction(() => !active.inputLease.dirty);
    await page.context().close();
  });

  test('a copy never sent by an actor still awaiting its capability is not dropped by the receipt grace', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => active.send('SLOW HOST'));
    await page.waitForTimeout(3400);   // longer than the 3 s receipt grace, shorter than the 5 s capability timeout
    assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), 9, 'still retained');
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 1, 'no fresh actor was opened');
    assert.doesNotMatch(await page.locator('#flash').textContent() ?? '', /was not sent/);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    // The capability then arrives: the unadmitted copy is dropped by the usual path, never sent.
    await page.waitForFunction(() => active.inputAck.pendingBytes === 0);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(frame => frame.kind === 'binary').length), 0);
    await page.context().close();
  });

  test('recovered phone text of a live session stays in memory, without a panel, after a storage round trip', async () => {
    const page = await open(true);
    await page.locator('#btn-menu').click();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => {
      const socket = window.__v2Sockets.at(-1)!;
      socket.announce();
      socket.close();
      active.send('RETAINED PHONE TEXT');
    });
    await page.waitForFunction(() => window.__v2Sockets.length === 2 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    const editor = page.locator('#line-text');
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#line-text')!.value === 'RETAINED PHONE TEXT');
    await page.evaluate(() => {
      saveRecoveredLine();
      restoreSavedLine(active);
    });
    assert.equal(await editor.inputValue(), 'RETAINED PHONE TEXT');
    assert.equal(await page.evaluate(() => active.inputLease.dirty), true);
    await mesh.newShell('parked-draft-target');
    await page.waitForFunction(() => !!find('parked-draft-target'));
    const originalLease = await page.evaluateHandle(() => active.inputLease);
    const frameCount = await page.evaluate(() => window.__v2Frames.length);
    await page.evaluate(() => active.show('parked-draft-target'));
    await page.waitForFunction(() => active.conn?.name === 'parked-draft-target');
    await page.waitForTimeout(100);
    // The live session's draft stays in memory for its return; no card shows it elsewhere.
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.equal(await page.evaluate(() => [...active.recoveredLineDrafts.values()].map(d => d.text).join()),
      'RETAINED PHONE TEXT');
    // Leaving the terminal releases the editor draft's reservation, as before.
    assert.equal(await originalLease.evaluate(lease => lease.dirty), false);
    assert.deepEqual(await page.evaluate(start => window.__v2Frames.slice(start)
      .filter(frame => frame.kind === 'control' && new URL(frame.url).pathname.endsWith('/v2-terminal'))
      .map(frame => JSON.parse(frame.data as string)).filter(frame => frame.t === 'h'), frameCount),
    [{t: 'h', slot: 4, generation: 17, dirty: false}]);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(frame => frame.kind === 'binary').length), 0);
    await page.context().close();
  });

  test('previous-incarnation input is dropped without replay when the obsolete-draft log cannot be written', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'mesh-obsolete-input-log') throw new DOMException('quota', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      active.send('KEEP THIS TEXT');
    });
    const oldCreated = await page.evaluate(() => find('v2-terminal').created);
    await page.route('**/api/sessions*', async route => {
      const response = await route.fetch({url: withoutSince(route.request().url())});
      const listing = await response.json();
      const session = listing.mesh.find((row: {name: string}) => row.name === 'v2-terminal');
      session.created = oldCreated + 1;
      session.pty_capabilities = ['acknowledged_input_v1', 'acknowledged_input_v2'];
      await route.fulfill({response, json: listing});
    });
    await page.evaluate(() => refresh());
    await page.waitForFunction(() => window.__v2Sockets.length >= 2 && localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => window.__v2Sockets.at(-1)!.announce());
    await page.waitForFunction(created =>
      !active.inputAcks.get(`v2-terminal\0${created}`)?.input.pendingBytes, oldCreated);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.equal(await page.locator('#dlg-compose').isVisible(), false);
    assert.equal(await page.evaluate(() => window.__v2Frames.filter(f => f.kind === 'binary').length), 1);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  const cachedV1 = async () => {
    const page = await open();
    let releaseListing!: () => void;
    const listingGate = new Promise<void>(resolve => { releaseListing = resolve; });
    let listingHeld!: () => void;
    const held = new Promise<void>(resolve => { listingHeld = resolve; });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('mesh.knownSessions') ?? '{}').rows
      ?.some((row: {name: string}) => row.name === 'v2-terminal'));
    await page.evaluate(() => {
      const known = JSON.parse(localStorage.getItem('mesh.knownSessions')!);
      known.rows.find((row: {name: string}) => row.name === 'v2-terminal').pty_capabilities = ['acknowledged_input_v1'];
      localStorage.setItem('mesh.knownSessions', JSON.stringify(known));
      store.set('workspace.v1', {active: 'v2-terminal',
        columns: [{active: 0, grow: 1, tabs: [{id: 'v2-terminal', kind: 'terminal'}]}]});
    });
    await page.route('**/api/sessions*', async route => {
      try {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json() as {mesh: {name: string; pty_capabilities?: string[]}[]};
        for (const row of listing.mesh) if (row.name === 'v2-terminal')
          row.pty_capabilities = ['acknowledged_input_v1', 'acknowledged_input_v2'];
        listingHeld();
        await listingGate;
        await route.fulfill({response, json: listing});
      } catch { /* The isolated page may close during a refresh. */ }
    });
    await page.reload();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    const early = await page.evaluate(() => window.__v2Sockets.at(-1)!.url);
    assert.match(early, /input_ack=1&input_ack_created=/);
    await page.evaluate(() => {
      const socket = window.__v2Sockets.at(-1)!;
      socket.announce({t: 'input_capability', supported: true,
        created: Number(new URL(socket.url).searchParams.get('input_ack_created')),
        id: new URL(socket.url).searchParams.get('input_ack_id')});
    });
    await held;
    return {page, releaseListing};
  };

  test('clean early cached-v1 attachment upgrades to observed same-incarnation v2', async () => {
    const {page, releaseListing} = await cachedV1();
    releaseListing();
    await page.waitForFunction(() => window.__v2Sockets.length === 2, undefined, {timeout: 7000});
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url),
      /input_ack=2&input_ack_mode=new/);
    assert.equal(await page.evaluate(() => active.inputAck?.version), 2);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('an attempted v2 attachment cannot rebind as v1 or raw after a same-incarnation v1 listing', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    assert.match(await page.evaluate(() => window.__v2Sockets[0]!.url), /input_ack=2/);
    await page.route('**/api/sessions*', async route => {
      try {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json() as {mesh: {name: string; pty_capabilities?: string[]}[]};
        for (const row of listing.mesh) if (row.name === 'v2-terminal')
          row.pty_capabilities = ['acknowledged_input_v1'];
        await route.fulfill({response, json: listing});
      } catch { /* The isolated page may close during a refresh. */ }
    });
    await page.evaluate(() => refresh());
    await page.waitForFunction(() => {
      const session = find('v2-terminal');
      return session?.pty_capabilities?.length === 1 &&
        session.pty_capabilities[0] === 'acknowledged_input_v1';
    });
    assert.equal(await page.evaluate(() => listedInputVersion(find('v2-terminal'))), 0);
    await page.evaluate(() => active.attach('v2-terminal'));
    assert.equal(await page.evaluate(() => window.__v2Sockets.length), 1,
      'the attempted v2 incarnation must not retry as v1 or raw');
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  for (const dirty of [false, true]) {
    test(`cached-v1 ${dirty ? 'ACKed partial draft' : 'pending bytes'} prevents observed v2 upgrade`, async () => {
      const {page, releaseListing} = await cachedV1();
      await page.evaluate(() => active.send('UNFINISHED'));
      if (dirty) await page.evaluate(() => {
        const socket = window.__v2Sockets.at(-1)!;
        socket.receipt({input_ack: true, seq: 1,
          created: Number(new URL(socket.url).searchParams.get('input_ack_created')),
          id: new URL(socket.url).searchParams.get('input_ack_id')});
      });
      assert.equal(await page.evaluate(() => active.inputLease.dirty), true);
      assert.equal(await page.evaluate(() => active.inputAck.pendingBytes), dirty ? 0 : 10);
      releaseListing();
      await page.waitForFunction(() => inventoryLoaded &&
        !document.querySelector('#list .item[data-id="v2-terminal"].row-loading'), undefined, {timeout: 7000});
      assert.equal(await page.evaluate(() => window.__v2Sockets.length), 1);
      assert.equal(await page.evaluate(() => active.inputAck?.version), 1);
      assert.equal(await page.evaluate(() => reloadHolds().some(h => h.kind === 'input-draft')), true);
      await page.unrouteAll({behavior: 'wait'});
      await page.context().close();
    });
  }

  test('a missing first capability never admits input, drops it and opens one fresh actor', async () => {
    const page = await open();
    await page.locator('#list .item[data-id="v2-terminal"]').click();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await page.evaluate(() => active.send('WAITING'));
    // After the capability timeout the unadmitted copy is dropped and one fresh actor opens.
    await page.waitForFunction(() => window.__v2Sockets.length === 2, undefined, {timeout: 8000});
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url), /input_ack=2&input_ack_mode=new/);
    assert.equal(await page.evaluate(() => active.inputAck?.pendingBytes), 0);
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f =>
      f.kind === 'binary' || JSON.parse(f.data as string).t === 'h')), []);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });

  test('a trusted cached v2 hint attaches before the listing without sending input', async () => {
    const page = await open();
    await page.waitForFunction(() =>
      JSON.parse(localStorage.getItem('mesh.knownSessions') ?? '{}').rows
        ?.some((row: {name: string; pty_capabilities?: string[]}) =>
          row.name === 'v2-terminal' && row.pty_capabilities?.includes('acknowledged_input_v2')));
    let answered = false;
    let releaseListing!: () => void;
    const listingGate = new Promise<void>(resolve => { releaseListing = resolve; });
    let listingHeld!: () => void;
    const held = new Promise<void>(resolve => { listingHeld = resolve; });
    await page.route('**/api/sessions*', async route => {
      try {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json() as {mesh: {name: string; pty_capabilities?: string[]}[]};
        for (const row of listing.mesh) if (row.name === 'v2-terminal')
          row.pty_capabilities = ['acknowledged_input_v1', 'acknowledged_input_v2'];
        listingHeld();
        await listingGate;
        answered = true;
        await route.fulfill({response, json: listing});
      } catch { /* Page closed before a delayed listing finishes. */ }
    });
    await page.evaluate(() => localTerminalSockets.get(active?.conn?.terminal)?.close());
    await page.evaluate(() => store.set('workspace.v1', {active: 'v2-terminal',
      columns: [{active: 0, grow: 1, tabs: [{id: 'v2-terminal', kind: 'terminal'}]}]}));
    await page.reload();
    await page.waitForFunction(() => localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
    await held;
    assert.equal(answered, false);
    assert.match(await page.evaluate(() => window.__v2Sockets.at(-1)!.url),
      /input_ack=2&input_ack_mode=new/);
    assert.deepEqual(await page.evaluate(() => window.__v2Frames.filter(f =>
      f.kind === 'binary' || JSON.parse(f.data as string).t === 'h')), []);
    releaseListing();
    await page.unrouteAll({behavior: 'wait'});
    await page.context().close();
  });
});
