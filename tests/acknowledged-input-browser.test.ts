// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {after, afterEach, before, describe, test} from 'node:test';
import {request, waitFor} from './ptyhost-wire-lib.ts';
import {type PaneView, recordControlMessages, settle, skip, TerminalMesh, waitForRow, withoutSince} from './terminal-browser-lib.ts';

type InputPane = {
  send(text: string): void;
  sendRaw(bytes: Uint8Array, complete?: boolean): boolean;
  term: PaneView['term'];
  inputLease?: {dirty: boolean};
  inputAck?: {state: string; pendingBytes: number; pendingHumanBytes: number; blocked?: boolean; retry(): boolean;
    binding?: {slot: number; generation: number; actorNonce: string}};
  conn?: {name: string; created: number; ended?: boolean; terminal: {isBound(name: string, created: number): boolean};
    v2AwaitingCapability?: boolean; replaying?: boolean; draining?: boolean; replayPending?: boolean};
  el: HTMLElement;
};
// The socket of a terminal handle (static/app.js, local adapter diagnostics).
declare const localTerminalSockets: WeakMap<object, any>;
declare const active: InputPane;
declare global {
  // eslint-disable-next-line no-var
  var __ackFrames: string[];
  // eslint-disable-next-line no-var
  var __heldTypingAcks: MessageEvent[];
  // eslint-disable-next-line no-var
  var __releaseTypingAck: () => void;
  // eslint-disable-next-line no-var
  var __legacyPreviousSocket: WebSocket | undefined;
  // eslint-disable-next-line no-var
  var __releaseLegacyAttachment: () => void;
  // eslint-disable-next-line no-var
  var __legacyHeldFrames: number;
}
const VIEWPORT = {width: 1200, height: 720};
const fence = 'browser-input-owner-0123456789abcdef';

describe('acknowledged browser input against a real PTY host', {skip}, () => {
  const mesh = new TerminalMesh({EIO_BACKEND: 'posix'});
  before(() => mesh.start());
  afterEach(() => mesh.closePages());
  after(() => mesh.stop());

  test('typing with delayed acknowledgements neither moves nor resizes the terminal', async () => {
    await mesh.newShell('ack-typing');
    const page = await mesh.openPage('ack-typing', VIEWPORT, recordControlMessages);
    try {
      await page.waitForFunction(() => active?.inputAck?.state === 'ready');
      await page.evaluate(() => active.term.focus());
      await settle(page);
      await page.evaluate(() => {
        const socket = localTerminalSockets.get(active.conn!.terminal), original = socket.onmessage!;
        window.__sent.length = 0;
        window.__heldTypingAcks = [];
        window.__releaseTypingAck = () => original.call(socket, window.__heldTypingAcks.shift()!);
        socket.onmessage = event => {
          if (typeof event.data === 'string') {
            const frame = JSON.parse(event.data);
            if (frame.t === 'input_ack' && frame.input_ack === true) {
              window.__heldTypingAcks.push(event);
              return;
            }
          }
          original.call(socket, event);
        };
      });
      const geometry = () => page.evaluate(() => {
        const {x, y, width, height} = active.el.querySelector('.term')!.getBoundingClientRect();
        return {x, y, width, height, rows: active.term.rows, cols: active.term.cols,
          panel: active.el.querySelector('.p-input-review') !== null};
      });
      const baseline = await geometry();
      assert.equal(baseline.panel, false, 'no retained-input panel exists');
      const samples = [];
      for (const key of ['x', 'y']) {
        await page.keyboard.press(key);
        await page.waitForFunction(() => window.__heldTypingAcks.length === 1 &&
          active.inputAck?.state === 'sending' && active.inputAck.pendingHumanBytes === 1);
        await page.waitForTimeout(115); // Leave time for the ResizeObserver/refit while the real ACK is held.
        samples.push(await geometry());
        await page.evaluate(() => window.__releaseTypingAck());
        await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
        await page.evaluate(() => new Promise<void>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        samples.push(await geometry());
      }
      const resizes = await page.evaluate(() => window.__sent.filter(frame => frame.t === 'r'));
      assert.deepEqual({samples, resizes}, {samples: [baseline, baseline, baseline, baseline], resizes: []});
      assert.equal(await page.evaluate(() => active.inputLease?.dirty), true);
    } finally { await page.context().close(); }
  });

  test('an attached browser no longer prevents acquisition, fenced bytes are dropped without a panel', async () => {
    await mesh.newShell('ack-browser');
    const page = await mesh.openPage('ack-browser', VIEWPORT);
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    const listing = await request(mesh.socketPath, {op: 'list_bound'}) as
      {name: string; created: number; creation_receipt: string}[];
    const entry = listing.find(s => s.name === 'ack-browser');
    assert.ok(entry);
    const control = (op: string) => request(mesh.socketPath,
      {op, name: entry.name, created: entry.created, creation_receipt: entry.creation_receipt, fence_id: fence});
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`ws://${location.host}/ws/ack-browser?rows=24&cols=80`);
      (window as typeof window & {__legacy?: WebSocket}).__legacy = socket;
      socket.onopen = () => resolve();
      socket.onerror = () => reject(Error('legacy attachment failed'));
    }));
    await waitFor('legacy WS attachment', 3000, async () => {
      const live = await request(mesh.socketPath, {op: 'list'}) as {name: string; attached: number}[];
      return live.some(s => s.name === 'ack-browser' && s.attached === 2);
    });
    assert.equal((await control('switch_input_acquire') as {reason: string}).reason, 'legacy_attachment');
    await page.evaluate(() => (window as typeof window & {__legacy?: WebSocket}).__legacy?.close());
    await waitFor('legacy WS detach', 3000, async () => {
      const live = await request(mesh.socketPath, {op: 'list'}) as {name: string; attached: number}[];
      return live.some(s => s.name === 'ack-browser' && s.attached === 1);
    });
    assert.deepEqual(await control('switch_input_acquire'), {ok: true});
    await page.evaluate(() => active.send("printf 'FENCED-%s\\n' should-not-run\r"));
    // The host refused the bytes: the copy is dropped by itself, with a passing notice only.
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.match(await page.locator('#flash').textContent() ?? '', /was not sent/);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.deepEqual(await control('switch_input_release'), {ok: true});
    // Release never submits the dropped bytes; typing again does.
    await page.evaluate(() => active.send("printf 'TYPED-%s\\n' again\r"));
    await waitForRow(page, 'TYPED-again');
    assert.equal(await page.evaluate(() => {
      const buffer = active.term.buffer.active;
      for (let y = 0; y < buffer.length; y++)
        if (buffer.getLine(y)?.translateToString(true) === 'FENCED-should-not-run') return true;
      return false;
    }), false, 'the fenced command never ran');
    await page.context().close();
  });

  test('disconnect with an uncertain ACK does not automatically resend on reconnect', async () => {
    await mesh.newShell('ack-uncertain');
    const page = await mesh.openPage('ack-uncertain', VIEWPORT, () => {
      window.__ackFrames = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (new URL(this.url).searchParams.get('input_ack') === '2' && data instanceof Uint8Array)
          window.__ackFrames.push(new TextDecoder().decode(data.subarray(4)));
        return send.call(this, data);
      };
    });
    const sockets: string[] = [];
    page.on('websocket', socket => {if (/^\/ws\/[^/]+$/.test(new URL(socket.url()).pathname)) sockets.push(socket.url());});
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    const initial = await page.evaluate(() => ({
      url: localTerminalSockets.get(active.conn!.terminal).url, binding: active.inputAck!.binding,
    }));
    const opened = new URL(initial.url).searchParams;
    assert.equal(opened.get('input_ack'), '2');
    assert.equal(opened.get('input_ack_mode'), 'new');
    assert.equal(opened.has('input_ack_nonce'), false);
    assert.ok(initial.binding);
    await page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn!.terminal) as WebSocket & {closedByTest?: boolean};
      const handler = socket.onmessage!;
      socket.onmessage = event => {
        if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') return;
        handler.call(socket, event);
      };
      active.send('echo UNCERTAIN-ONCE\r');
      socket.closedByTest = true;
      socket.close();
    });
    await page.waitForFunction(() => localTerminalSockets.get(active.conn?.terminal)?.readyState === 3);
    const beforeReconnect = await page.evaluate(() => active.inputAck?.pendingBytes);
    await page.evaluate(() => active.send('OFFLINE-NO-ADMISSION'));
    assert.equal(await page.evaluate(() => active.inputAck?.pendingBytes), beforeReconnect! + 20,
      'offline input is retained locally for review');
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0, 'no retained-input panel');
    const previous = await page.evaluate(() => {
      const pane = active as InputPane & {inputAcks: Map<string, {id: string; input: object; lease: object}>};
      const entry = pane.inputAcks.get(`ack-uncertain\0${pane.conn!.created}`)!;
      (window as typeof window & {__oldInput?: object}).__oldInput = entry.input;
      return entry.id;
    });
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    // The resumed attachment confirms the actor; the copy whose receipt was lost is then
    // dropped by itself and input continues on a fresh actor, with nothing replayed.
    await page.waitForFunction(id => {
      // A fresh actor can be ready before its terminal has received the capability.
      const pane = active as InputPane & {inputAcks: Map<string, {id: string}>};
      const conn = pane.conn as {
        created: number;
        replaying?: boolean;
        draining?: boolean;
        replayPending?: boolean;
        terminal: {isBound(name: string, created: number): boolean};
      } | undefined;
      return localTerminalSockets.get(conn?.terminal)?.readyState === 1 &&
        conn?.terminal?.isBound('ack-uncertain', conn.created) && !pane.conn?.v2AwaitingCapability &&
        active.inputAck?.state === 'ready' && !!active.inputAck.binding &&
        active.inputAck.pendingBytes === 0 && pane.inputAcks.get(`ack-uncertain\0${conn.created}`)?.id !== id &&
        !conn.replaying && !conn.draining && !conn.replayPending;
    }, previous);
    assert.equal(await page.evaluate(() => {
      const old = (window as typeof window & {__oldInput?: {state: string; pendingBytes: number}}).__oldInput!;
      return `${old.state}:${old.pendingBytes}`;
    }), 'halted:0', 'the old actor halts and never sends another frame');
    assert.deepEqual(dialogs, [], 'nothing asks the person to decide');
    const resumed = sockets.map(url => new URL(url).searchParams).find(params => params.get('input_ack_mode') === 'resume');
    assert.ok(resumed, 'the reconnect first resumes the same actor');
    assert.equal(resumed.get('input_ack_nonce'), initial.binding.actorNonce);
    assert.equal(resumed.get('input_ack_slot'), String(initial.binding.slot));
    assert.equal(resumed.get('input_ack_generation'), String(initial.binding.generation));
    assert.equal(new URL(sockets.at(-1)!).searchParams.get('input_ack_mode'), 'new', 'then a fresh actor takes over');
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0, 'no retained-input panel');
    assert.deepEqual((await page.evaluate(() => window.__ackFrames)).filter(
      text => text.includes('UNCERTAIN-ONCE')), ['echo UNCERTAIN-ONCE\r'],
    'reconnecting must not replay an uncertain input frame');
    assert.equal((await page.evaluate(() => window.__ackFrames)).some(text => text.includes('OFFLINE-NO-ADMISSION')),
      false, 'offline input is not automatically sent on reconnect');
    const rows = await request(mesh.socketPath, {op: 'list_bound'}) as
      {name: string; created: number; creation_receipt: string}[];
    const row = rows.find(s => s.name === 'ack-uncertain');
    assert.ok(row);
    assert.equal(await page.evaluate(() => active.conn!.created), row.created, 'the same incarnation');
    assert.equal((await request(mesh.socketPath, {op: 'switch_input_acquire',
      name: row.name, created: row.created, creation_receipt: row.creation_receipt,
      fence_id: fence}) as {reason?: string}).reason, 'input_pending',
    'the native dirty lease must survive a local uncertain drop');
    const admission = await page.evaluate(() => {
      const state = () => {
        const c = active.conn as typeof active.conn & {name: string; created: number;
          replaying?: boolean; draining?: boolean; replayPending?: boolean;
          terminal: {isBound(name: string, created: number): boolean}};
        const ack = active.inputAck;
        return {bound: c?.terminal.isBound(c.name, c.created), awaitingCapability: c?.v2AwaitingCapability,
          replaying: c?.replaying, draining: c?.draining, replayPending: c?.replayPending,
          ack: ack && {state: ack.state, bound: !!ack.binding, blocked: ack.blocked, pendingBytes: ack.pendingBytes},
          frames: window.__ackFrames.length};
      };
      const before = state();
      active.send("printf 'AFTER-REVIEW\\n'\r");
      return {before, after: state()};
    });
    try { await waitForRow(page, 'AFTER-REVIEW'); }
    catch (error) {
      const rows = await page.evaluate(() => {
        const buffer = active.term.buffer.active;
        return Array.from({length: buffer.length}, (_, y) => buffer.getLine(y)?.translateToString(true));
      });
      assert.fail(`${String(error)}; input admission: ${JSON.stringify(admission)}; synthetic rows: ${JSON.stringify(rows)}`);
    }
    await page.context().close();
  });

  test('a fenced phone drops refused input without a panel above the terminal', async () => {
    await mesh.newShell('ack-phone');
    const page = await mesh.openPage('ack-phone', {width: 390, height: 780}, undefined, undefined,
      {phone: true});
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    const listing = await request(mesh.socketPath, {op: 'list_bound'}) as
      {name: string; created: number; creation_receipt: string}[];
    const entry = listing.find(s => s.name === 'ack-phone');
    assert.ok(entry);
    const control = (op: string) => request(mesh.socketPath,
      {op, name: entry.name, created: entry.created, creation_receipt: entry.creation_receipt, fence_id: fence});
    assert.deepEqual(await control('switch_input_acquire'), {ok: true});
    const before = await page.locator('.pane.active .term').boundingBox();
    await page.evaluate(() => active.send('phone input\r'));
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.deepEqual(await page.locator('.pane.active .term').boundingBox(), before,
      'the terminal does not move');
    assert.deepEqual(await control('switch_input_release'), {ok: true});
    await page.context().close();
  });

  test('a reported sequence error drops the copy and reconnects a fresh attachment by itself', async () => {
    await mesh.newShell('ack-rejected');
    const page = await mesh.openPage('ack-rejected', VIEWPORT);
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn!.terminal);
      const original = socket.onmessage!;
      socket.onmessage = function (event) {
        if (typeof event.data === 'string') {
          const message = JSON.parse(event.data);
          if (message.t === 'input_ack' && message.input_ack === true) {
            socket.onmessage = original;
            original.call(socket, new MessageEvent('message', {data: JSON.stringify({
              ...message, input_ack: false, reason: 'sequence_gap',
            })}));
            return;
          }
        }
        original.call(socket, event);
      };
      (window as typeof window & {__firstInput?: unknown}).__firstInput = active.inputAck;
      active.send('x');
    });
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    // The halted actor's copy is dropped and a fresh attachment opens by itself.
    await page.waitForFunction(() => localTerminalSockets.get(active.conn?.terminal)?.readyState === 1 &&
      active.inputAck !== (window as typeof window & {__firstInput?: unknown}).__firstInput &&
      active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.deepEqual(dialogs, []);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    await settle(page);
    assert.equal(await page.evaluate(() =>
      active.sendRaw(new TextEncoder().encode("\x15printf 'RECONNECTED\\n'\r"), true)), true,
    'the replacement attachment accepts the new command');
    await waitForRow(page, 'RECONNECTED');
    await page.context().close();
  });

  test('v2 input_rejected closes its own socket and drops uncertain input, then reattaches once', async () => {
    await mesh.newShell('ack-input-rejected');
    const page = await mesh.openPage('ack-input-rejected', VIEWPORT);
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn!.terminal);
      (window as typeof window & {__rejectedSocket?: WebSocket}).__rejectedSocket = socket;
      (window as typeof window & {__rejectedInput?: unknown}).__rejectedInput = active.inputAck;
      const original = socket.onmessage!;
      socket.onmessage = event => {
        if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') return;
        original.call(socket, event);
      };
      active.send('RETAIN-REJECTED');
      original.call(socket, new MessageEvent('message', {data: JSON.stringify({t: 'input_rejected'})}));
    });
    // The rejected actor is blocked: its copy is dropped, it never sends again, and
    // one fresh attachment opens for the same incarnation.
    await page.waitForFunction(() => {
      const w = window as typeof window & {__rejectedSocket?: WebSocket; __rejectedInput?: unknown};
      return w.__rejectedSocket?.readyState === WebSocket.CLOSED && active.inputAck !== w.__rejectedInput &&
        active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0 && localTerminalSockets.get(active.conn?.terminal)?.readyState === 1;
    });
    assert.deepEqual(await page.evaluate(() => {
      const old = (window as typeof window & {__rejectedInput?: {state: string; blocked: boolean; pendingBytes: number}}).__rejectedInput!;
      return [old.state, old.blocked, old.pendingBytes];
    }), ['halted', true, 0]);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => new URL(localTerminalSockets.get(active.conn!.terminal).url).searchParams.get('input_ack')), '2');
    await page.context().close();
  });

  test('a retired actor cannot send lease controls through a new actor of the same name', async () => {
    await mesh.newShell('ack-actor-lease');
    const page = await mesh.openPage('ack-actor-lease', VIEWPORT, () => {
      (window as typeof window & {__leaseControls?: string[]}).__leaseControls = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === 'string' && JSON.parse(data).t === 'h')
          (window as typeof window & {__leaseControls: string[]}).__leaseControls.push(data);
        return send.call(this, data);
      };
    });
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => {
      const pane = active as InputPane & {inputAcks: Map<string, {lease: {reconnect(): void; release(): void}}>;
        oldLease?: {reconnect(): void; release(): void}};
      const socket = localTerminalSockets.get(pane.conn!.terminal), original = socket.onmessage!;
      socket.onmessage = event => {
        if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') return;
        original.call(socket, event);
      };
      pane.send('OLD-UNCERTAIN');
      original.call(socket, new MessageEvent('message', {data: JSON.stringify({t: 'input_rejected'})}));
      pane.oldLease = [...pane.inputAcks.values()][0]!.lease;
    });
    // A dirty former actor stays addressable for obsolete-input logging. Wait
    // for the distinct current actor to bind before testing the old lease.
    await page.waitForFunction(() => {
      const pane = active as InputPane & {oldLease?: unknown};
      const c = active.conn;
      return active.inputLease !== pane.oldLease && active.inputAck?.state === 'ready' &&
        !!active.inputAck.binding && !!c?.terminal?.isBound(c.name, c.created) &&
        !c.v2AwaitingCapability && !c.replaying && !c.draining && !c.replayPending &&
        localTerminalSockets.get(c.terminal)?.readyState === WebSocket.OPEN;
    });
    const controls = await page.evaluate(() => {
      const pane = active as InputPane & {oldLease: {reconnect(): void; release(): void}};
      const sent = (window as typeof window & {__leaseControls: string[]}).__leaseControls;
      sent.length = 0;
      pane.oldLease.reconnect();
      pane.oldLease.release();
      return sent.slice();
    });
    assert.deepEqual(controls, []);
    await page.context().close();
  });

  test('an obsolete dirty draft record is logged and forgotten without sending input', async () => {
    await mesh.newShell('ack-old-draft');
    await mesh.newShell('ack-new-draft');
    const page = await mesh.openPage('ack-old-draft', VIEWPORT, () => {
      (window as typeof window & {__leaseControls?: string[]}).__leaseControls = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === 'string' && JSON.parse(data).t === 'h')
          (window as typeof window & {__leaseControls: string[]}).__leaseControls.push(data);
        return send.call(this, data);
      };
    });
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => active.send('OLD-DRAFT'));
    await page.waitForFunction(() => active.inputAck?.pendingBytes === 0 && active.inputLease?.dirty);
    await page.evaluate(() => (active as InputPane & {show(name: string): void}).show('ack-new-draft'));
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck?.binding &&
      !active.conn?.v2AwaitingCapability && (active as InputPane & {id: string}).id === 'ack-new-draft');
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0,
      'another session’s draft is never shown in this session');
    await page.evaluate(() => (active as InputPane & {show(name: string): void}).show('ack-old-draft'));
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck?.binding &&
      !active.conn?.v2AwaitingCapability && active.inputLease?.dirty &&
      (active as InputPane & {id: string}).id === 'ack-old-draft');
    const old = (await request(mesh.socketPath, {op: 'list_bound'}) as {name: string; created: number}[])
      .find(row => row.name === 'ack-old-draft');
    assert.ok(old);
    await page.evaluate(oldCreated => {
      const inputs = (active as InputPane & {inputAcks: Map<string, {lease?: {dirty: boolean}}>}).inputAcks;
      const remove = inputs.delete;
      (window as Window & {__oldAckDeletion?: boolean | null}).__oldAckDeletion = null;
      inputs.delete = function (key) {
        if (key.split('\0')[1] === String(oldCreated))
          (window as Window & {__oldAckDeletion?: boolean | null}).__oldAckDeletion = inputs.get(key)?.lease?.dirty ?? false;
        return remove.call(this, key);
      };
    }, old.created);
    // Advance the same terminal's real incarnation. A different session's
    // draft must not be offered as an action in the current session.
    await waitFor('agent start window to elapse', 5000, async () => {
      const result = await request(mesh.socketPath, {op: 'stop_agent_if', name: old.name,
        created: old.created, agent: 'codex'}) as {ok: boolean; reason?: string};
      if (!result.ok) assert.equal(result.reason, 'agent_starting');
      return result.ok;
    });
    await page.evaluate(() => refresh());
    await page.waitForFunction(previous => {
      const c = active.conn;
      return c?.created !== previous && active.inputAck?.state === 'ready' &&
        !!active.inputAck.binding && !!c?.terminal?.isBound(c.name, c.created) &&
        !c.v2AwaitingCapability && !c.replaying && !c.draining && !c.replayPending &&
        localTerminalSockets.get(c.terminal)?.readyState === WebSocket.OPEN;
    }, old.created);
    await page.waitForFunction(() => (window as Window & {__oldAckDeletion?: boolean | null}).__oldAckDeletion !== null);
    const obsolete = await page.evaluate(oldCreated => ({
      dirtyAtDeletion: (window as Window & {__oldAckDeletion?: boolean | null}).__oldAckDeletion,
      oldRecordPresent: [...(active as InputPane & {inputAcks: Map<string, unknown>}).inputAcks.keys()]
        .some(key => key.split('\0')[1] === String(oldCreated)),
      log: (JSON.parse(localStorage.getItem('mesh-obsolete-input-log') || '[]') as {name: string; created: string}[])
        .filter(entry => entry.name === 'ack-old-draft' && entry.created === String(oldCreated)),
    }), old.created);
    assert.equal(obsolete.oldRecordPresent, false, 'the obsolete actor record is forgotten');
    assert.equal(typeof obsolete.dirtyAtDeletion, 'boolean', 'the old actor deletion was observed');
    assert.ok(obsolete.log.length <= 1, 'obsolete input metadata is never logged twice');
    if (obsolete.dirtyAtDeletion) assert.equal(obsolete.log.length, 1,
      'a draft still dirty at deletion is logged before it is forgotten');
    assert.equal(await page.evaluate(() => active.sendRaw(new TextEncoder().encode('CURRENT-DRAFT'))), true,
      'the current incarnation accepts the draft before its acknowledgement is observed');
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    await page.waitForFunction(() => active.inputAck?.pendingBytes === 0 && active.inputLease?.dirty);
    const result = await page.evaluate(() => {
      (window as typeof window & {__leaseControls: string[]}).__leaseControls.length = 0;
      return [...(active as InputPane & {inputAcks: Map<string, {lease: {dirty: boolean}}>}).inputAcks.keys()];
    });
    assert.equal(result.length, 1);
    assert.equal(await page.evaluate(() => (active as InputPane & {inputAcks: Map<string, unknown>}).inputAcks.size), 1);
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), true,
      'an existing current draft still blocks reload');
    assert.equal(await page.evaluate(() => safeToReload()), false);
    assert.deepEqual(await page.evaluate(() => (window as typeof window & {__leaseControls: string[]}).__leaseControls), []);
    await page.context().close();
  });

  test('retained input resolution logs an obsolete draft once before deleting it', async () => {
    await mesh.newShell('ack-obsolete-resolution');
    const page = await mesh.openPage('ack-obsolete-resolution', VIEWPORT);
    try {
      await page.waitForFunction(() => active?.inputAck?.state === 'ready');
      await page.evaluate(() => refresh());
      await page.waitForFunction(() => listingObserved());
      const result = await page.evaluate(() => {
        const pane = active as InputPane & {conn: {name: string; created: number};
          inputAcks: Map<string, unknown>; resolveRetainedInput(): void};
        const staleCreated = '1';
        const key = `${pane.conn.name}\0${staleCreated}`;
        pane.inputAcks.set(key, {input: {pendingBytes: 0, retainedConnection: null, state: 'ready'},
          lease: {dirty: true}});
        const logKey = 'mesh-obsolete-input-log';
        localStorage.removeItem(logKey);
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === logKey) throw new DOMException('storage unavailable', 'QuotaExceededError');
          return setItem.call(this, name, value);
        };
        try { pane.resolveRetainedInput(); }
        finally { Storage.prototype.setItem = setItem; }
        const retainedWhenLogFails = pane.inputAcks.has(key);
        pane.resolveRetainedInput();
        pane.resolveRetainedInput();
        return {staleCreated, retainedWhenLogFails, deletedAfterLog: !pane.inputAcks.has(key),
          log: JSON.parse(localStorage.getItem(logKey) || '[]') as {name: string; created: string}[]};
      });
      assert.equal(result.retainedWhenLogFails, true);
      assert.equal(result.deletedAfterLog, true);
      assert.deepEqual(result.log.map(({name, created}) => ({name, created})),
        [{name: 'ack-obsolete-resolution', created: result.staleCreated}],
        'the obsolete input is logged exactly once');
    } finally { await page.context().close(); }
  });

  test('a halted dirty actor survives reconnect until the observed incarnation changes', async () => {
    await mesh.newShell('ack-halted-draft');
    const page = await mesh.openPage('ack-halted-draft', VIEWPORT, () => {
      (window as typeof window & {__leaseControls?: string[]}).__leaseControls = [];
      (window as typeof window & {__inputFrames?: string[]}).__inputFrames = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === 'string' && JSON.parse(data).t === 'h')
          (window as typeof window & {__leaseControls: string[]}).__leaseControls.push(data);
        if (data instanceof Uint8Array)
          (window as typeof window & {__inputFrames: string[]}).__inputFrames.push(new TextDecoder().decode(data.subarray(4)));
        return send.call(this, data);
      };
    });
    try {
      await page.waitForFunction(() => active?.inputAck?.state === 'ready');
      await page.evaluate(() => active.send('UNCERTAIN-DRAFT'));
      await page.waitForFunction(() => active.inputAck?.pendingBytes === 0 && active.inputLease?.dirty);
      const old = (await request(mesh.socketPath, {op: 'list_bound'}) as {name: string; created: number}[])
        .find(row => row.name === 'ack-halted-draft');
      assert.ok(old);
      assert.equal(await page.evaluate(() => (active.conn as {created?: number}).created), old.created,
        'the observed listing still identifies the current incarnation');
      const actorId = await page.evaluate(() => {
        const pane = active as InputPane & {inputAcks: Map<string, {id: string; input: any; lease: any}>};
        const current = [...pane.inputAcks.values()].find(value => value.input === pane.inputAck)!;
        Object.defineProperty(current.input, 'state', {configurable: true, value: 'halted'});
        return current.id;
      });
      await page.evaluate(() => (window as typeof window & {__leaseControls: string[]}).__leaseControls.length = 0);
      const before = await page.evaluate(() => {
        const pane = active as InputPane & {inputAcks: Map<string, {id: string}>};
        return [...pane.inputAcks.keys()];
      });
      assert.equal(before.length, 1);
      await page.evaluate(() => (active as InputPane & {reconnectHaltedInput(): boolean}).reconnectHaltedInput());
      await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck?.binding &&
        !active.conn?.v2AwaitingCapability);
      const retained = await page.evaluate(() => {
        const pane = active as InputPane & {inputAcks: Map<string, {id: string; lease: {dirty: boolean}; input: any}>};
        return [...pane.inputAcks].map(([key, entry]) => ({key, id: entry.id, dirty: entry.lease.dirty,
          current: entry.input === pane.inputAck}));
      });
      assert.ok(retained.some(entry => entry.id === actorId && entry.dirty && !entry.current), JSON.stringify(retained));
      assert.ok(retained.some(entry => entry.current && !entry.dirty), JSON.stringify(retained));
      assert.equal(retained.length, 2, 'one retained old actor and one fresh actor exist');
      assert.equal(new Set(retained.map(entry => entry.id)).size, 2, 'the fresh attachment has its own actor');
      assert.deepEqual(await page.evaluate(id => (window as typeof window & {__leaseControls: string[]}).__leaseControls
        .map(frame => JSON.parse(frame)).filter(frame => frame.client_id === id).map(frame => frame.dirty), actorId), [],
        'reconnect never sends controls for the uncertain actor');
      assert.deepEqual(await page.evaluate(() => (window as typeof window & {__inputFrames: string[]}).__inputFrames),
        ['UNCERTAIN-DRAFT'], 'reconnect never resends uncertain input');

      await waitFor('agent start window to elapse', 5000, async () => {
        const result = await request(mesh.socketPath, {op: 'stop_agent_if', name: old.name,
          created: old.created, agent: 'codex'}) as {ok: boolean; reason?: string};
        if (!result.ok) assert.equal(result.reason, 'agent_starting');
        return result.ok;
      });
      await page.evaluate(() => refresh());
      await page.waitForFunction(previous => active.conn?.created !== previous &&
        active.inputAck?.state === 'ready' && active.inputAck?.binding && !active.conn?.v2AwaitingCapability, old.created);
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('mesh-obsolete-input-log') || '[]')
        .filter((entry: {name: string}) => entry.name === 'ack-halted-draft').length), 1);
      assert.deepEqual(await page.evaluate(id => (window as typeof window & {__leaseControls: string[]}).__leaseControls
        .map(frame => JSON.parse(frame)).filter(frame => frame.client_id === id).map(frame => frame.dirty), actorId), [],
        'obsolete cleanup never sends controls for the uncertain actor');
      assert.deepEqual(await page.evaluate(() => (window as typeof window & {__inputFrames: string[]}).__inputFrames),
        ['UNCERTAIN-DRAFT'], 'obsolete cleanup never resends uncertain input');
    } finally { await page.context().close(); }
  });

  for (const [phone, former] of [[false, false], [true, false], [false, true]]) test(`closed session's acknowledged draft record is forgotten by itself (${phone ? 'phone' : 'desktop'}${former ? ', record of a former actor' : ''})`, async () => {
    const suffix = (phone ? 'phone' : 'desktop') + (former ? '-former' : '');
    const old = `dirty-old-${suffix}`, current = `dirty-current-${suffix}`;
    await mesh.newShell(old);
    await mesh.newShell(current);
    const page = await mesh.signIn(phone ? {width: 390, height: 780} : VIEWPORT, () => {
      (window as any).__draftControls = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === 'string') {
          try { if (JSON.parse(data).t === 'h') (window as any).__draftControls.push(data); } catch {}
        }
        return send.call(this, data);
      };
    }, undefined, {phone});
    try {
      if (phone) await page.locator('#btn-menu').click();
      await page.locator(`#list .loose .item[data-id="${old}"]`).click();
      // The ACK capability can arrive before this terminal is bound and its replay has drained.
      await page.waitForFunction(name => {
        const conn = active?.conn as {
          created: number;
          replaying?: boolean;
          draining?: boolean;
          replayPending?: boolean;
          terminal: {isBound(name: string, created: number): boolean};
        } | undefined;
        return conn?.terminal?.isBound(name, conn.created) && active.inputAck?.state === 'ready' &&
          active.inputAck.binding && !active.conn?.v2AwaitingCapability &&
          !conn.replaying && !conn.draining && !conn.replayPending;
      }, old);
      await page.evaluate(() => active.send('unfinished command'));
      await page.waitForFunction(() => active.inputAck?.pendingBytes === 0 && active.inputLease?.dirty);
      const entry = (await request(mesh.socketPath, {op: 'list_bound'}) as {name:string;created:number}[]).find(row => row.name === old)!;
      await page.evaluate(name => (active as any).show(name), current);
      // Binding the new actor reasserts its clean lease. Finish that handshake before
      // resetting the trace used to check the obsolete draft's Forget action.
      await page.waitForFunction(name => (active as any)?.conn?.name === name
        && active.inputAck?.state === 'ready' && active.inputAck.binding
        && !active.conn?.v2AwaitingCapability, current);
      await page.evaluate(() => { (window as any).__draftControls = []; });
      assert.equal(await page.evaluate(() => reloadHolds().some(h => h.kind === 'input-draft')), true,
        'the live session keeps its draft record, in memory only');
      assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
      // A former actor's record is kept under a key ending in its actor id (as after its retained
      // socket closed). Synthetic: the record is re-keyed in place, the actor itself is unchanged.
      if (former) await page.evaluate(name => {
        const pane = active as any, key = [...pane.inputAcks.keys()].find((k: string) => k.startsWith(name + '\0'))!;
        const entry = pane.inputAcks.get(key), lease = pane.inputLeases.get(key);
        pane.inputAcks.delete(key); pane.inputLeases.delete(key);
        pane.inputAcks.set(`${key}\0former-actor`, entry); pane.inputLeases.set(`${key}\0former-actor`, lease);
      }, old);
      assert.deepEqual(await request(mesh.socketPath, {op: 'kill_if', name: old, created: entry.created}), {ok: true});
      await waitFor('old session gone', 10000, async () => !(await request(mesh.socketPath, {op: 'list'}) as {name:string}[]).some(row => row.name === old));
      // The session is gone: its browser record is forgotten by itself, with no card to click.
      await page.waitForFunction(() => !reloadHolds().some(h => h.kind === 'input-draft'));
      assert.equal(await page.evaluate(name => [...(active as any).inputAcks.keys()].some((key: string) =>
        key.startsWith(name + '\0')), old), false);
      assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
      assert.equal(await page.evaluate(() => reloadHolds().length), 0, 'no other recovery hold remains');
      assert.deepEqual(await page.evaluate(() => (window as any).__draftControls), [], 'forget sends no remote lease release');
    } finally { await page.context().close(); }
  });

  test('discarding a rejected final frame does not clear an acknowledged partial draft lease', async () => {
    await mesh.newShell('ack-partial');
    const page = await mesh.openPage('ack-partial', VIEWPORT);
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => active.send('PARTIAL-DRAFT'));
    await page.waitForFunction(() =>
      active.inputAck?.pendingBytes === 0 && active.inputLease?.dirty === true);
    await page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn!.terminal), original = socket.onmessage!;
      socket.onmessage = event => {
        if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') {
          const ack = JSON.parse(event.data);
          if (ack.input_ack === true) {
            socket.onmessage = original;
            original.call(socket, new MessageEvent('message', {data: JSON.stringify({
              ...ack, input_ack: false, reason: 'input_pending',
            })}));
            return;
          }
        }
        original.call(socket, event);
      };
      active.send('\r');
    });
    // Refused, never delivered: the copy is dropped by itself; the partial draft keeps its lease.
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), true);
    await page.context().close();
  });

  test('observed incarnation replacement rebinds without replaying old retained input', async () => {
    await mesh.newShell('ack-replace');
    const page = await mesh.openPage('ack-replace', VIEWPORT, () => {
      window.__ackFrames = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (new URL(this.url).searchParams.get('input_ack') === '2' && data instanceof Uint8Array)
          window.__ackFrames.push(new TextDecoder().decode(data.subarray(4)));
        return send.call(this, data);
      };
    });
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    const old = await page.evaluate(() => active.conn!.created);
    await page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn!.terminal);
      const original = socket.onmessage!;
      socket.onmessage = event => {
        if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') return;
        original.call(socket, event);
      };
      active.send('OLD-UNACKED');
    });
    await page.waitForFunction(() => (active.inputAck?.pendingBytes ?? 0) > 0);
    // A real observed row, not a speculative cached hint, replaces this name.
    // Simulate an observed row replacement without affecting the real host.
    await page.evaluate(previous => {
      const s = find('ack-replace');
      s.created = previous + 1;
      s.provisional = false;
      syncPanesWithListing(true);
    }, old);
    await page.waitForFunction(previous => active.conn?.created === previous + 1, old);
    // The previous incarnation's copy is dropped by itself, never sent to the new one.
    await page.waitForFunction(() => !active.inputAcks.get(`ack-replace\0${active.conn!.created - 1}`)?.input.pendingBytes);
    assert.equal((await page.evaluate(() => window.__ackFrames)).filter(x => x === 'OLD-UNACKED').length, 1);
    assert.equal(await page.evaluate(() => active.inputAck?.pendingBytes), 0);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), false,
      'the old actor retains its dirty lease independently of the fresh incarnation');
    await page.context().close();
  });

  test('pane close and automatic reload retain pending input until an explicit decision', async () => {
    await mesh.newShell('ack-close');
    const page = await mesh.openPage('ack-close', VIEWPORT);
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn!.terminal), original = socket.onmessage!;
      socket.onmessage = event => {
        if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') return;
        original.call(socket, event);
      };
      active.send('RETAIN-ME');
    });
    await page.waitForFunction(() => (active.inputAck?.pendingBytes ?? 0) > 0);
    assert.equal(await page.evaluate(() => reloadHolds().some(h => h.kind === 'input-ack')), true);
    assert.equal(await page.evaluate(() => safeToReload()), false);
    assert.equal(await page.evaluate(() => {
      const prior = reloadApp;
      let reloaded = false;
      reloadApp = () => { reloaded = true; };
      try {
        if (!loadedVersion) throw Error('client version missing from test page');
        Object.defineProperty(document, 'visibilityState', {configurable: true, value: 'hidden'});
        checkClientVersion('review-test-new-version');
        return reloaded;
      } finally { reloadApp = prior; }
    }), false, 'a hidden page with pending ACK bytes must not reload automatically');
    let warning = '';
    page.once('dialog', dialog => { warning = dialog.message(); return dialog.dismiss(); });
    await page.evaluate(() => requestReload());
    assert.match(warning, /some bytes may already have arrived/i);
    assert.ok((await page.evaluate(() => active.inputAck?.pendingBytes))! > 0,
      'declining the manual reload keeps the pending bytes and pane');
    await page.evaluate(() => addPane());
    page.once('dialog', dialog => dialog.dismiss());
    await page.evaluate(() => closePane(panes.find(p => p.id === 'ack-close')));
    assert.ok((await page.evaluate(() => panes.find(p => p.id === 'ack-close')?.inputAck?.pendingBytes))! > 0);
    page.once('dialog', dialog => dialog.accept());
    await page.evaluate(() => closePane(panes.find(p => p.id === 'ack-close')));
    assert.equal(await page.evaluate(() => panes.some(p => p.id === 'ack-close')), false);
    await page.context().close();
  });

  test('an acknowledged partial draft blocks automatic reload and warns on close; a lost receipt keeps its lease', async () => {
    await mesh.newShell('ack-dirty-draft');
    const page = await mesh.openPage('ack-dirty-draft', VIEWPORT);
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => active.send('PARTIAL-DRAFT'));
    await page.waitForFunction(() => active.inputAck?.pendingBytes === 0 && active.inputLease?.dirty);
    assert.equal(await page.evaluate(() => reloadHolds().some(h => h.kind === 'input-draft')), true);
    assert.equal(await page.evaluate(() => safeToReload()), false);
    await page.evaluate(() => addPane());
    let closeWarning = '';
    page.once('dialog', dialog => { closeWarning = dialog.message(); return dialog.dismiss(); });
    await page.evaluate(() => closePane(panes.find(p => p.id === 'ack-dirty-draft')));
    assert.match(closeWarning, /already[- ]sent/i);
    assert.equal(await page.evaluate(() => panes.find(p => p.id === 'ack-dirty-draft')?.inputLease?.dirty), true);
    await page.evaluate(() => setActive(panes.find(p => p.id === 'ack-dirty-draft')));
    let reloadWarning = '';
    page.once('dialog', dialog => { reloadWarning = dialog.message(); return dialog.dismiss(); });
    await page.evaluate(() => requestReload());
    assert.match(reloadWarning, /already[- ]sent/i);
    await page.evaluate(() => {
      const socket = localTerminalSockets.get(active.conn!.terminal), original = socket.onmessage!;
      socket.onmessage = event => {
        if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') return;
        original.call(socket, event);
      };
      const w = window as typeof window & {__droppedInput?: unknown; __droppedLease?: unknown};
      w.__droppedInput = active.inputAck; w.__droppedLease = active.inputLease;
      active.send('UNCONFIRMED');
      socket.close();
    });
    // The lost receipt is resolved by itself: the copy is dropped, the old actor halts and
    // keeps its native lease (never released), and a fresh actor takes over the input.
    await page.waitForFunction(() => {
      const w = window as typeof window & {__droppedInput?: {state: string; pendingBytes: number}};
      return w.__droppedInput?.state === 'halted' && w.__droppedInput.pendingBytes === 0 &&
        active.inputAck !== w.__droppedInput && active.inputAck?.state === 'ready';
    });
    assert.equal(await page.evaluate(() =>
      (window as typeof window & {__droppedLease?: {dirty: boolean}}).__droppedLease?.dirty), true);
    assert.equal(await page.locator('.pane.active .p-input-review').count(), 0);
    await page.context().close();
  });

  test('listing-enabled attachment keeps only the selected pane’s pending keyboard focus', async () => {
    await mesh.newShell('ack-focus');
    const page = await mesh.openPage('ack-focus', VIEWPORT);
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => {
      active.conn!.waitingListing = true;
      active.conn!.focusRequested = true;
      syncPanesWithListing(true);
    });
    await page.waitForFunction(() =>
      localTerminalSockets.get(active.conn?.terminal)?.readyState === WebSocket.OPEN && active.conn?.focusRequested === false &&
      document.activeElement === active.term.textarea);
    // A passive pane may wait for the same listing, but must not take focus
    // away from a different pane the person selected in the meantime.
    await page.evaluate(() => {
      const previous = active;
      addPane();
      setActive(panes.find(p => p !== previous));
      previous.conn!.waitingListing = true;
      previous.conn!.focusRequested = true;
      syncPanesWithListing(true);
    });
    assert.equal(await page.evaluate(() => panes.some(p => p !== active && p.conn?.focusRequested)), false);
    await page.context().close();
  });

  test('an open legacy socket refuses raw input until its incarnation is bound', async () => {
    await mesh.newShell('legacy-binding');
    const page = await mesh.signIn(VIEWPORT, undefined, undefined, {routes: async page => {
      await page.addInitScript(() => {
        const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage')!;
        Object.defineProperty(WebSocket.prototype, 'onmessage', {...descriptor, set(handler) {
          if (!handler || new URL(this.url).pathname !== '/ws/legacy-binding') {
            descriptor.set!.call(this, handler);
            return;
          }
          const socket = this, frames: MessageEvent[] = [];
          let holding = true;
          window.__legacyHeldFrames = 0;
          window.__releaseLegacyAttachment = () => {
            holding = false;
            for (const frame of frames.splice(0)) handler.call(socket, frame);
          };
          descriptor.set!.call(socket, (event: MessageEvent) => {
            if (!holding) return handler.call(socket, event);
            frames.push(event);
            window.__legacyHeldFrames = frames.length;
          });
        }});
      });
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json() as {mesh: {name: string; pty_capabilities?: string[]}[]};
        for (const row of listing.mesh) if (row.name === 'legacy-binding') row.pty_capabilities = [];
        await route.fulfill({response, json: listing});
      });
    }});
    try {
      await page.locator('#list .item[data-id="legacy-binding"]').click();
      await page.waitForFunction(() => window.__legacyHeldFrames > 0 &&
        localTerminalSockets.get(active?.conn?.terminal)?.readyState === WebSocket.OPEN);
      assert.equal(await page.evaluate(() => active.inputAck), null);
      assert.equal(await page.evaluate(() => active.sendRaw(new TextEncoder().encode("printf 'LEGACY-EARLY\\n'\r"), true)), false);
      await page.evaluate(() => window.__releaseLegacyAttachment());
      await page.waitForFunction(() => {
        const c = active?.conn as {terminal: {isBound(name: string, created: number): boolean}; name: string; created: number};
        return c?.terminal?.isBound(c.name, c.created);
      });
      assert.equal(await page.evaluate(() => active.sendRaw(new TextEncoder().encode("printf 'LEGACY-BOUND\\n'\r"), true)), true);
      await waitForRow(page, 'LEGACY-BOUND');
      assert.equal((await page.evaluate(() => {
        const buffer = active.term.buffer.active;
        return Array.from({length: buffer.length}, (_, y) => buffer.getLine(y)?.translateToString(true));
      })).some(row => row?.includes('LEGACY-EARLY')), false, 'refused bytes are never replayed');
    } finally { await page.context().close(); }
  });

  test('observed legacy listing keeps raw input across a reconnect', async () => {
    await mesh.newShell('legacy-reconnect');
    const page = await mesh.signIn(VIEWPORT, undefined, undefined, {routes: async page => {
      await page.route('**/api/sessions*', async route => {
        const response = await route.fetch({url: withoutSince(route.request().url())});
        const listing = await response.json().catch(() => null) as
          {mesh?: {name: string; pty_capabilities?: string[]}[]} | null;
        if (!Array.isArray(listing?.mesh)) return route.fulfill({response});
        for (const row of listing.mesh) if (row.name === 'legacy-reconnect') row.pty_capabilities = [];
        await route.fulfill({response, json: listing});
      });
    }});
    try {
      await page.locator('#list .item[data-id="legacy-reconnect"]').click();
      await page.waitForFunction(() => {
        const c = active?.conn;
        return c?.name === 'legacy-reconnect' && c.terminal?.isBound(c.name, c.created) &&
          !c.v2AwaitingCapability && !c.replaying && !c.draining && !c.replayPending;
      });
      const created = await page.evaluate(() => active.conn!.created);
      assert.equal(await page.evaluate(() => active.inputAck), null);
      assert.equal(new URL(await page.evaluate(() => localTerminalSockets.get(active.conn!.terminal).url)).searchParams.has('input_ack'), false);
      assert.equal(await page.evaluate(() => active.sendRaw(new TextEncoder().encode("printf 'LEGACY-FIRST\\n'\r"), true)), true,
        'the first legacy command is admitted');
      await waitForRow(page, 'LEGACY-FIRST');
      await page.evaluate(() => {
        window.__legacyPreviousSocket = localTerminalSockets.get(active.conn!.terminal);
        window.__legacyPreviousSocket!.close();
      });
      await page.waitForFunction(created => {
        const c = active?.conn, socket = c && localTerminalSockets.get(c.terminal);
        return c?.name === 'legacy-reconnect' && c.created === created &&
          socket !== window.__legacyPreviousSocket && socket?.readyState === WebSocket.OPEN &&
          c.terminal?.isBound(c.name, c.created) && !c.v2AwaitingCapability &&
          !c.replaying && !c.draining && !c.replayPending;
      }, created);
      assert.equal(await page.evaluate(() => active.sendRaw(new TextEncoder().encode("printf 'LEGACY-SECOND\\n'\r"), true)), true,
        'the replacement socket admits the second legacy command');
      await waitForRow(page, 'LEGACY-SECOND');
    } finally { await mesh.closePages(); }
  });

  test('real focus and SGR mouse reports ACK without a draft; blur cannot clear human input', async () => {
    await mesh.newShell('ack-reports');
    const page = await mesh.openPage('ack-reports', VIEWPORT, () => {
      window.__ackFrames = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (new URL(this.url).searchParams.get('input_ack') === '2' && data instanceof Uint8Array)
          window.__ackFrames.push(new TextDecoder().decode(data.subarray(4)));
        return send.call(this, data);
      };
    });
    await page.waitForFunction(() => active?.inputAck?.state === 'ready');
    await page.evaluate(() => {
      active.send("stty raw -echo; printf '\\033[?1049h\\033[?1004h\\033[?1003h\\033[?1006h\\033[2J'; exec cat >/dev/null");
      active.send('\r');
    });
    await page.waitForFunction(() => {
      const modes = (active as typeof active & {term: {modes: {sendFocusMode: boolean; mouseTrackingMode: string}}}).term.modes;
      return modes.sendFocusMode && modes.mouseTrackingMode === 'any' &&
        active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0;
    });
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), false,
      `the setup command should be complete: ${JSON.stringify(await page.evaluate(() => window.__ackFrames))}`);
    const listing = await request(mesh.socketPath, {op: 'list_bound'}) as
      {name: string; created: number; creation_receipt: string}[];
    const entry = listing.find(s => s.name === 'ack-reports');
    assert.ok(entry);
    let fenceId = fence;
    const control = (op: string) => request(mesh.socketPath,
      {op, name: entry.name, created: entry.created, creation_receipt: entry.creation_receipt, fence_id: fenceId});
    await page.locator('.pane.active .xterm textarea').focus();
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.waitForFunction(() => window.__ackFrames.some(frame => frame === '\x1b[O'));
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), false);
    await waitFor('focus report drained without dirty draft', 3000,
      async () => (await control('switch_input_acquire') as {ok?: boolean}).ok === true);
    assert.deepEqual(await control('switch_input_release'), {ok: true});
    assert.equal((await control('switch_input_acquire') as {reason?: string}).reason, 'fence_retired');
    fenceId = `${fence}-mouse`;

    const box = await page.locator('.pane.active .xterm-screen').boundingBox();
    assert.ok(box);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForFunction(() =>
      window.__ackFrames.some(frame => /^\x1b\[<0;\d+;\d+M$/.test(frame)) &&
      window.__ackFrames.some(frame => /^\x1b\[<0;\d+;\d+m$/.test(frame)));
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), false);
    await waitFor('mouse reports drained without dirty draft', 3000,
      async () => (await control('switch_input_acquire') as {ok?: boolean}).ok === true);
    assert.deepEqual(await control('switch_input_release'), {ok: true});
    fenceId = `${fence}-human`;

    await page.evaluate(() => active.send('HUMAN-DRAFT'));
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), true);
    const priorFocusOuts = await page.evaluate(() =>
      window.__ackFrames.filter(frame => frame === '\x1b[O').length);
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.waitForFunction(before =>
      window.__ackFrames.filter(frame => frame === '\x1b[O').length > before, priorFocusOuts);
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputAck.pendingBytes === 0);
    assert.equal(await page.evaluate(() => active.inputLease?.dirty), true,
      'focus-out and its ACK cannot mark a human draft complete');
    assert.equal((await control('switch_input_acquire') as {reason: string}).reason, 'input_pending');
    await page.evaluate(() => active.send('\r'));
    await page.waitForFunction(() => active.inputAck?.state === 'ready' && active.inputLease?.dirty === false);
    await waitFor('human completion releases lease', 3000,
      async () => (await control('switch_input_acquire') as {ok?: boolean}).ok === true);
    assert.deepEqual(await control('switch_input_release'), {ok: true});
    await page.context().close();
  });

  // Issue #336: a web server restart between a write and its receipt used to leave a
  // retained-input panel on the pane until someone clicked it. A restarted server first lists no
  // session (management still pending); when the copy is dropped during that listing, the fresh
  // attachment must still open by itself once the session is listed again.
  for (const [unlisted, pendingBeforeResume] of [[false, false], [true, false], [true, true]]) test(`a web server restart before the receipt leaves no panel and sends the input once${
    pendingBeforeResume ? ', with pending inventory before reconnect' :
      unlisted ? ', also when the copy is dropped before the session is listed again' : ''}`, async () => {
    const name = pendingBeforeResume ? 'ack-restart-pending' : unlisted ? 'ack-restart-unlisted' : 'ack-restart';
    await mesh.newShell(name);
    const page = await mesh.openPage(name, VIEWPORT, () => {
      window.__ackFrames = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (new URL(this.url).searchParams.get('input_ack') === '2' && data instanceof Uint8Array)
          window.__ackFrames.push(new TextDecoder().decode(data.subarray(4)));
        return send.call(this, data);
      };
    });
    let releaseRestartListing = () => {};
    try {
      await page.waitForFunction(() => active?.inputAck?.state === 'ready' && active.inputAck.binding &&
        !active.conn?.v2AwaitingCapability);
      const dialogs: string[] = [];
      page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
      await page.evaluate(() => {
        const socket = localTerminalSockets.get(active.conn!.terminal), original = socket.onmessage!;
        socket.onmessage = event => {
          if (typeof event.data === 'string' && event.data.startsWith('{') && JSON.parse(event.data).t === 'input_ack') return;
          original.call(socket, event);
        };
        (window as typeof window & {__lostInput?: unknown; __lostSocket?: WebSocket}).__lostInput = active.inputAck;
        (window as typeof window & {__lostSocket?: WebSocket}).__lostSocket = socket;
        active.send("printf 'RESTART-%s\\n' once\r");
      });
      await page.waitForFunction(() => active.inputAck?.state === 'sending' && active.inputAck.pendingBytes > 0);
      // The ACK handler is withheld, not the command bytes. Wait until the PTY has
      // rendered the command before restarting mesh-web so this test isolates a
      // lost receipt rather than racing the server's input write against shutdown.
      await waitForRow(page, 'RESTART-once');
      // Once the resumed actor is attached, every listing answers as a just-started server does,
      // until the copy has been dropped.
      let hideSessions = false, restarting = false;
      const restartListing = new Promise<void>(resolve => { releaseRestartListing = resolve; });
      if (unlisted) await page.route(url => url.pathname === '/api/sessions', async route => {
        if (!restarting && !hideSessions) return route.continue();
        // Hold the first reconnect listing until restartServer has returned. This makes
        // the ordering independent of whether the browser or server becomes ready first.
        if (restarting) await restartListing;
        const response = await route.fetch().catch(() => null);
        if (!response) return route.abort('connectionrefused');
        if (!hideSessions) return route.fulfill({response});
        const listing = await response.json().catch(() => null);
        if (!listing || typeof listing !== 'object') return route.fulfill({response});
        await route.fulfill({response, json: {...listing, mesh: [], management: {state: 'pending'}, full: true, complete: false}});
      });
      if (unlisted) { restarting = true; hideSessions = pendingBeforeResume; }
      await mesh.restartServer();
      releaseRestartListing();
      if (unlisted) {
        // The close observer needs a listed row to resume the old actor. Only
        // then hide it: this scenario drops a resumed actor's copy while unlisted.
        if (!pendingBeforeResume) await page.waitForFunction(() => {
          const saved = window as typeof window & {__lostInput?: {attached: boolean}; __lostSocket?: WebSocket};
          const socket = localTerminalSockets.get(active.conn?.terminal);
          return active.inputAck === saved.__lostInput && saved.__lostInput?.attached &&
            socket !== saved.__lostSocket && socket?.readyState === WebSocket.OPEN;
        }, undefined, {timeout: 20000});
        restarting = false;
        hideSessions = true;
        await page.evaluate(() => { void refresh(); });
        await page.waitForFunction(() => listingObserved() === false, undefined, {timeout: 20000});
        if (pendingBeforeResume) {
          // A successful empty pending listing in the close observer defers resume.
          // Keep this separate ordering covered: restoring inventory must recover
          // the pane without replaying the write whose receipt was lost.
          await page.waitForFunction(() => active.conn?.ended === true);
          assert.equal(await page.evaluate(() => listingObserved()), false);
          assert.equal(await page.evaluate(() =>
            (window as typeof window & {__lostInput?: {pendingBytes: number}}).__lostInput!.pendingBytes > 0), true);
        } else {
          assert.notEqual(await page.evaluate(() =>
            (window as typeof window & {__lostInput?: {state: string}}).__lostInput!.state), 'halted',
          'the pending listing is applied before the copy is dropped');
          await page.waitForFunction(() =>
            (window as typeof window & {__lostInput?: {attached: boolean}}).__lostInput!.attached, undefined, {timeout: 20000});
          await page.waitForFunction(() =>
            (window as typeof window & {__lostInput?: {state: string}}).__lostInput!.state === 'halted', undefined, {timeout: 20000});
          assert.equal(await page.evaluate(() => listingObserved()), false, 'the copy was dropped before the session was listed');
        }
        hideSessions = false;
        await page.evaluate(() => { void refresh(); });
        await page.waitForFunction(() => listingObserved(), undefined, {timeout: 20000});
      }
      await page.waitForFunction(() => {
        const lost = (window as typeof window & {__lostInput?: {state: string; pendingBytes: number}}).__lostInput!;
        return lost.state === 'halted' && lost.pendingBytes === 0 && active.inputAck !== lost &&
          active.inputAck?.state === 'ready' && localTerminalSockets.get(active.conn?.terminal)?.readyState === WebSocket.OPEN;
      }, undefined, {timeout: 20000});
      await waitForRow(page, 'RESTART-once');
      assert.equal(await page.locator('.pane.active .p-input-review').count(), 0, 'no retained-input panel');
      assert.deepEqual(dialogs, []);
      assert.equal((await page.evaluate(() => window.__ackFrames)).filter(frame => frame.includes('RESTART-')).length, 1,
        'the write whose receipt was lost is never sent again');
      assert.equal(await page.evaluate(() => reloadHolds().some(h => h.kind === 'input-ack')), false);
      await page.evaluate(() => active.sendRaw(new TextEncoder().encode("\x15printf 'AFTER-%s\\n' restart\r"), true));
      await waitForRow(page, 'AFTER-restart');
    } finally { releaseRestartListing(); await mesh.closePages(); }
  });

  test('a failed browser body drains its listing routes before a later server restart', async () => {
    let releaseRoute!: () => void;
    const release = new Promise<void>(resolve => { releaseRoute = resolve; });
    let routePending = false, routeCalls = 0;
    const page = await mesh.signIn(VIEWPORT, undefined, undefined, {routes: async page => {
      await page.route('**/api/sessions*', async route => {
        routeCalls++;
        const response = await route.fetch();
        const controlled = new URL(route.request().url()).searchParams.has('cleanup-control');
        if (controlled) { routePending = true; await release; }
        await route.fulfill({response});
        if (controlled) routePending = false;
      });
    }});
    const request = page.evaluate(() => fetch('/api/sessions?cleanup-control=1').then(response => response.status))
      .then(status => ({status}), error => ({error})); // Own cancellation when the context closes.
    try {
      await waitFor('the controlled listing route', 20000, () => routePending);
      const context = page.context(), close = context.close.bind(context), unroute = page.unrouteAll.bind(page);
      let cleanupStarted = false, closeStarted = false;
      page.unrouteAll = async options => { cleanupStarted = true; return unroute(options); };
      context.close = async options => { closeStarted = true; await close(options); };
      const failure = new Error('controlled browser body failure');
      const outcome = (async () => {
        try { throw failure; } finally { await mesh.closePages(); }
      })().then(() => null, error => error);
      try {
        await waitFor('route cleanup to start', 20000, () => cleanupStarted);
        assert.equal(closeStarted, false, 'context stays alive while its route callback is held');
        assert.equal(routePending, true);
      } finally { releaseRoute(); }
      assert.equal(await outcome, failure, 'cleanup preserves the original body failure');
      assert.equal(routePending, false, 'the route callback completed before close');
      assert.equal(closeStarted, true);
      assert.equal(page.isClosed(), true);
      await request;
      const retiredCalls = routeCalls;
      await mesh.restartServer();
      assert.equal(routeCalls, retiredCalls, 'retired page cannot poll a later server incarnation');
    } finally { releaseRoute(); }
  });
});
