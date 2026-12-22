// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ownerTerminalDeadline} from '../backend/readonly-runner/managed-v1-consent.ts';
import {startManagedV1Interactive} from '../backend/readonly-runner/managed-v1-interactive.ts';
import {createDocumentReader} from '../static/runner-document-v3.ts';
import type {Documents} from '../backend/readonly-runner/managed-v1-documents.ts';
import type {UploadStore} from '../backend/readonly-runner/managed-v1-upload.ts';
import type {NativeResizeResult} from '../backend/readonly-runner/managed-v1-pty-writer.ts';

const selected = {name: 'one', created: 12};
const fingerprint = Uint8Array.from({length: 32}, () => 7);
const request = JSON.stringify({v: 3, t: 'interactive_request', ...selected});

function fixture(confirm: (request: unknown, signal: AbortSignal) => Promise<boolean> = async () => true,
  extra: {checkOwner?: () => Promise<void>; signal?: AbortSignal; uploads?: UploadStore; documents?: Documents; allowInteractive?: boolean; scoped?: {handle(data: unknown): Promise<void>; close(): void;
    setInteractiveGranted?(value: boolean, ready?: () => boolean): void}} = {}) {
  const listeners = new Set<() => void>();
  const sent: unknown[] = [];
  let bufferedAmount = 0;
  const channel = {readyState: 'open', get bufferedAmount() {return bufferedAmount;},
    onmessage: null as ((event: {data: unknown}) => void) | null,
    addEventListener(_type: 'close', listener: () => void) { listeners.add(listener); },
    removeEventListener(_type: 'close', listener: () => void) { listeners.delete(listener); },
    send(data: string) { sent.push(JSON.parse(data)); },
    close() { this.readyState = 'closed'; for (const listener of listeners) listener(); }};
  const events: string[] = [];
  let writerOpen = true;
  let sizeListener: ((size: {rows: number; cols: number; owner: 'you' | 'other' | 'none'}) => void) | null = null;
  const writer = {isOpen() { return writerOpen; }, async input(seq: number, bytes: Buffer) {
    events.push(`input:${seq}:${bytes.toString('hex')}`); return true;
  }, async resize(rows: number, cols: number): Promise<NativeResizeResult> {
    events.push(`resize:${rows}:${cols}`);
    return {accepted: true, rows, cols, owner: 'you'};
  }, setSizeListener(listener: typeof sizeListener) {sizeListener = listener;},
  close() { writerOpen = false; events.push('writer_closed'); }};
  const aborter = new AbortController();
  const control = startManagedV1Interactive({channel, selected, browserFingerprint: fingerprint,
    socketPath: '/private/pty', signal: aborter.signal, confirm, ...extra,
    openWriter: async (path, session) => {
      assert.equal(path, '/private/pty'); assert.deepEqual(session, selected); return writer;
    }});
  return {channel, control, aborter, sent, events, writer,
    setBufferedAmount(value: number) {bufferedAmount = value;},
    sizeReport(size: {rows: number; cols: number; owner: 'you' | 'other' | 'none'}) {sizeListener?.(size);},
    receive(value: string) { channel.onmessage?.({data: value}); }};
}

async function until(check: () => boolean) {
  for (let n = 0; n < 100 && !check(); n++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(check());
}

test('the earlier owner deadline closes a granted writer and its channel without another frame', async t => {
  t.mock.method(Date, 'now', () => 10_000);
  const timers: AbortController[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 2000);
    const timer = new AbortController();
    timers.push(timer);
    return timer.signal;
  });
  assert.equal(ownerTerminalDeadline(10, 15_000), null);
  assert.equal(ownerTerminalDeadline(15, 9999), null);
  assert.equal(ownerTerminalDeadline(15, NaN), null);
  assert.equal(ownerTerminalDeadline(3_000_000, 3_000_000_000), null);
  assert.equal(timers.length, 0);
  for (const [expiry, certificate] of [[12, 15_000], [15, 12_000]] as const) {
    const deadline = ownerTerminalDeadline(expiry, certificate);
    assert.ok(deadline);
    const parent = new AbortController();
    const f = fixture(undefined, {signal: AbortSignal.any([parent.signal, deadline])});
    f.receive(request);
    await until(() => f.sent.length === 1);
    assert.deepEqual(f.sent[0], {v: 3, t: 'interactive_granted', ...selected});
    assert.equal(f.writer.isOpen(), true);
    timers.shift()!.abort();
    assert.equal(parent.signal.aborted, false);
    assert.equal(f.channel.readyState, 'closed');
    assert.equal(f.writer.isOpen(), false);
    assert.deepEqual(f.events, ['writer_closed']);
    assert.equal(f.sent.length, 1);
  }
});

test('one separate consent gates writer, native input ACK and resize ACK', async () => {
  let confirmed = 0;
  const f = fixture(async (value, signal) => {
    confirmed++;
    assert.deepEqual({...value as object, browserFingerprint: undefined},
      {...selected, browserFingerprint: undefined});
    assert.equal(signal.aborted, false);
    return true;
  });
  assert.equal(confirmed, 0);
  f.receive(request);
  await until(() => f.sent.length === 1);
  assert.deepEqual(f.sent[0], {v: 3, t: 'interactive_granted', ...selected});
  f.receive(JSON.stringify({v: 3, t: 'input', seq: 1, data: 'YQ'}));
  await until(() => f.sent.length === 2);
  assert.deepEqual(f.sent[1], {v: 3, t: 'input_ack', seq: 1, accepted: true});
  f.receive(JSON.stringify({v: 3, t: 'resize', seq: 1, rows: 24, cols: 80}));
  await until(() => f.sent.length === 3);
  assert.deepEqual(f.sent[2], {v: 3, t: 'resize_ack', seq: 1, rows: 24, cols: 80, accepted: true});
  assert.deepEqual(f.events, ['input:1:61', 'resize:24:80']);
  f.control.close();
  assert.deepEqual(f.events, ['input:1:61', 'resize:24:80', 'writer_closed']);
});

test('native size changes are reported only after interactive consent and stop at close', async () => {
  const f = fixture();
  f.sizeReport({rows: 30, cols: 90, owner: 'other'});
  assert.equal(f.sent.length, 0);
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.sizeReport({rows: 40, cols: 120, owner: 'other'});
  assert.deepEqual(f.sent[1], {v: 3, t: 'size_report', ...selected,
    rows: 40, cols: 120, owner: 'other'});
  f.control.close();
  f.sizeReport({rows: 50, cols: 140, owner: 'other'});
  assert.equal(f.sent.length, 2);
});

test('a later native size report follows its correlated resize ACK on the wire', async () => {
  const f = fixture();
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.writer.resize = async () => {
    f.sizeReport({rows: 30, cols: 90, owner: 'other'});
    return {accepted: true, rows: 24, cols: 80, owner: 'you'};
  };
  f.receive(JSON.stringify({v: 3, t: 'resize', seq: 1, rows: 24, cols: 80}));
  await until(() => f.sent.length === 3);
  assert.deepEqual(f.sent[1], {v: 3, t: 'resize_ack', seq: 1,
    rows: 24, cols: 80, accepted: true});
  assert.deepEqual(f.sent[2], {v: 3, t: 'size_report', ...selected,
    rows: 30, cols: 90, owner: 'other'});
  f.control.close();
});

test('a refused native size above the render cap remains valid metadata', async () => {
  const f = fixture();
  f.writer.resize = async () => ({accepted: false, rows: 65535, cols: 1001, owner: 'other'});
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.receive(JSON.stringify({v: 3, t: 'resize', seq: 1, rows: 24, cols: 80}));
  await until(() => f.sent.length === 2);
  assert.deepEqual(f.sent[1], {v: 3, t: 'resize_ack', seq: 1,
    rows: 24, cols: 80, accepted: false, actual_rows: 65535, actual_cols: 1001,
    owner: 'other'});
  assert.equal(f.channel.readyState, 'open');
  f.control.close();
});

test('native reports fail closed before sending when the DataChannel is backed up', async () => {
  const f = fixture();
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.setBufferedAmount(256 * 1024 + 1);
  f.sizeReport({rows: 30, cols: 90, owner: 'other'});
  assert.equal(f.channel.readyState, 'closed');
  assert.equal(f.sent.length, 1, 'no report entered the backed-up channel');
});

test('a refused size claim reports actual native geometry without closing the channel', async () => {
  const f = fixture();
  f.writer.resize = async () => ({accepted: false, rows: 30, cols: 90, owner: 'other'});
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.receive(JSON.stringify({v: 3, t: 'resize', seq: 1, rows: 24, cols: 80}));
  await until(() => f.sent.length === 2);
  assert.deepEqual(f.sent[1], {v: 3, t: 'resize_ack', seq: 1,
    rows: 24, cols: 80, accepted: false, actual_rows: 30, actual_cols: 90, owner: 'other'});
  assert.equal(f.channel.readyState, 'open');
  f.receive(JSON.stringify({v: 3, t: 'resize', seq: 2, rows: 25, cols: 81}));
  await until(() => f.sent.length === 3);
  assert.deepEqual(f.sent[2], {v: 3, t: 'resize_ack', seq: 2,
    rows: 25, cols: 81, accepted: false, actual_rows: 30, actual_cols: 90, owner: 'other'});
  f.control.close();
});

test('native writer EOF revokes interactive snapshot capability without closing the channel', async () => {
  let ready: (() => boolean) | undefined;
  const f = fixture(async () => true, {scoped: {
    async handle() {}, close() {},
    setInteractiveGranted(value: boolean, current?: () => boolean) {
      ready = value ? current : undefined;
    },
  }});
  f.receive(request);
  await until(() => f.sent.length === 1);
  assert.equal(ready?.(), true);
  f.writer.close();
  assert.equal(f.channel.readyState, 'open');
  assert.equal(ready?.(), false);
  f.control.close();
});

test('one dispatcher routes scoped snapshots while interactive control is off', async () => {
  const seen: unknown[] = [];
  let closed = 0;
  const f = fixture(async () => { throw new Error('TTY must not be requested'); },
    {allowInteractive: false, scoped: {async handle(data) { seen.push(data); },
      close() { closed++; }}});
  const snapshot = JSON.stringify({v: 3, t: 'inventory_snapshot_v1_request', seq: 1,
    ...selected});
  f.receive(snapshot);
  await until(() => seen.length === 1);
  assert.deepEqual(seen, [snapshot]);
  f.receive(request);
  await until(() => f.channel.readyState === 'closed');
  assert.equal(closed, 1);
  assert.deepEqual(f.events, []);
});

test('oversized scoped frame is rejected before routing or parsing', async () => {
  for (const padding of ['x'.repeat(16 * 1024), 'é'.repeat(8192)]) {
    let routed = 0;
    const f = fixture(async () => { throw new Error('TTY must not be requested'); },
      {allowInteractive: false, scoped: {async handle() { routed++; }, close() {}}});
    f.receive(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_request', seq: 1,
      ...selected, padding}));
    await until(() => f.channel.readyState === 'closed');
    assert.equal(routed, 0);
    assert.deepEqual(f.events, []);
  }
});

test('snapshot and native input may finish independently on the same channel', async () => {
  let releaseSnapshot!: () => void;
  let releaseInput!: (accepted: boolean) => void;
  const f = fixture(async () => true, {scoped: {
    handle: () => new Promise(resolve => { releaseSnapshot = resolve; }), close() {},
  }});
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.writer.input = async () => new Promise(resolve => { releaseInput = resolve; });
  const snapshot = JSON.stringify({v: 3, t: 'inventory_snapshot_v1_request', seq: 1,
    ...selected});
  f.receive(snapshot);
  await until(() => releaseSnapshot !== undefined);
  f.receive(JSON.stringify({v: 3, t: 'input', seq: 1, data: 'YQ'}));
  await until(() => releaseInput !== undefined);
  releaseInput(true);
  await until(() => f.sent.length === 2);
  assert.deepEqual(f.sent[1], {v: 3, t: 'input_ack', seq: 1, accepted: true});
  assert.equal(f.channel.readyState, 'open');
  releaseSnapshot();
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(f.channel.readyState, 'open');
  f.control.close();
});

test('snapshot can complete while native input ACK is pending', async () => {
  let releaseInput!: (accepted: boolean) => void;
  let snapshotCount = 0;
  const f = fixture(async () => true, {scoped: {
    async handle() { snapshotCount++; }, close() {},
  }});
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.writer.input = async () => new Promise(resolve => { releaseInput = resolve; });
  f.receive(JSON.stringify({v: 3, t: 'input', seq: 1, data: 'YQ'}));
  await until(() => releaseInput !== undefined);
  f.receive(JSON.stringify({v: 3, t: 'inventory_snapshot_v1_request', seq: 1,
    ...selected}));
  await until(() => snapshotCount === 1);
  assert.equal(f.channel.readyState, 'open');
  releaseInput(true);
  await until(() => f.sent.length === 2);
  assert.deepEqual(f.sent[1], {v: 3, t: 'input_ack', seq: 1, accepted: true});
  f.control.close();
});

test('wrong incarnation, denial and duplicate request never attach a writer', async () => {
  const wrong = fixture();
  wrong.receive(JSON.stringify({v: 3, t: 'interactive_request', name: 'one', created: 13}));
  await until(() => wrong.channel.readyState === 'closed');
  assert.deepEqual(wrong.events, []);
  const denied = fixture(async () => false);
  denied.receive(request);
  await until(() => denied.sent.length === 1);
  assert.deepEqual(denied.sent[0], {v: 3, t: 'interactive_refused', reason: 'denied'});
  assert.deepEqual(denied.events, []);
  denied.receive(request);
  await until(() => denied.channel.readyState === 'closed');
});

test('close during pending TTY consent aborts and cannot grant later', async () => {
  let release!: (value: boolean) => void;
  const f = fixture((_value, signal) => {
    assert.equal(signal.aborted, false);
    return new Promise(resolve => { release = resolve; });
  });
  f.receive(request);
  await until(() => release !== undefined);
  f.channel.close();
  release(true);
  await new Promise(resolve => setTimeout(resolve, 1));
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.events, []);
});

test('writer cleanup failure cannot retain a channel listener', async () => {
  const f = fixture();
  f.receive(request);
  await until(() => f.sent.length === 1);
  f.writer.close = () => { throw new Error('writer_close_failed'); };
  assert.doesNotThrow(() => f.channel.close());
  assert.equal(f.channel.onmessage, null);
  assert.equal(f.aborter.signal.aborted, false);
});

test('file requests share the granted terminal without consuming input sequences', async () => {
  const ref = 'a'.repeat(32);
  const url = '/view/runner-document/' + ref + '?raw=1';
  const content = Buffer.alloc(32769, 65);
  let live = true;
  let reads = 0;
  const f = fixture(undefined, {documents: {
    async current() {return live;},
    async describe(target, bases) {
      return target === 'notes.md' && bases[0] === '/work' ?
        {target: '/work/notes.md', ext: '.md', ref} : null;
    },
    async read(id) {
      reads++;
      return id === ref ? {kind: 'file', bytes: content} : {kind: 'out_of_scope'};
    },
  }});
  const reader = createDocumentReader({send: text => f.receive(text)}, selected, f.aborter.signal);
  const sent = f.channel.send.bind(f.channel);
  f.channel.send = text => {
    assert.ok(Buffer.byteLength(text) <= 16384);
    if (!reader.receive(JSON.parse(text))) sent(text);
  };
  assert.equal((await reader.request(url)).status, 403);
  const describe = () => reader.request('/api/view', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({target: 'notes.md', base: '/work', bases: ['/work']})});
  assert.equal((await describe()).status, 403);
  assert.equal(reads, 0);
  f.receive(request);
  await until(() => f.sent.length === 1);
  assert.equal((await reader.request('/api/view')).status, 403);
  const description = await describe();
  assert.equal(description.status, 200);
  assert.deepEqual(await description.json(), {kind: 'file', target: '/work/notes.md', ext: '.md',
    url: '/view/runner-document/' + ref, sandbox: '', inert: false});
  assert.equal((await reader.request(url, {method: 'POST'})).status, 403);
  assert.equal((await reader.request(url.replace(ref, 'b'.repeat(32)))).status, 403);
  assert.equal((await reader.request(url, {destination: 'iframe'})).status, 403);
  const response = await reader.request(url, {method: 'GET', destination: 'empty', cache: 'no-store', redirect: 'error'});
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), content);
  live = false;
  assert.equal((await describe()).status, 403);
  assert.equal((await reader.request(url)).status, 403);
  f.receive(JSON.stringify({v: 3, t: 'input', seq: 1, data: 'YQ'}));
  await until(() => f.sent.length === 2);
  assert.deepEqual(f.sent[1], {v: 3, t: 'input_ack', seq: 1, accepted: true});
  assert.equal(f.channel.readyState, 'open');
  reader.close();
  f.control.close();
});

test('a document cancelled during backpressure leaves the next read usable', async () => {
  const url = '/view/runner-document/' + 'a'.repeat(32) + '?static=1';
  const started = Promise.withResolvers<void>();
  const f = fixture(undefined, {documents: {
    async current() {return true;},
    async read() {started.resolve(); return {kind: 'file', bytes: Buffer.from('ok')};},
  }});
  f.receive(request);
  await until(() => f.sent.length === 1);
  const reader = createDocumentReader({send: text => f.receive(text)}, selected, f.aborter.signal);
  f.channel.send = text => { assert.ok(reader.receive(JSON.parse(text))); };
  f.setBufferedAmount(100000);
  const controller = new AbortController();
  const first = reader.request(url, {signal: controller.signal});
  await started.promise;
  controller.abort();
  await assert.rejects(first, {name: 'AbortError'});
  await assert.rejects(reader.request(url, {signal: controller.signal}), {name: 'AbortError'});
  f.setBufferedAmount(0);
  assert.equal(await (await reader.request(url)).text(), 'ok');
  assert.equal(f.channel.readyState, 'open');
  reader.close();
  f.control.close();
});

test('a stalled upload and late frames do not close a granted terminal or block the next file', async t => {
  let checks = 0;
  let writes = 0;
  const f = fixture(undefined, {uploads: {
    async current() { return ++checks === 1 ? new Promise<boolean>(() => {}) : true; },
    async begin() { return {
      async append() { writes++; }, async commit() { return '/uploads/a'; }, abort() {},
    }; },
  }});
  f.receive(request);
  await until(() => f.sent.length === 1);
  t.mock.timers.enable({apis: ['setTimeout']});
  const begin = (seq: number) => f.receive(JSON.stringify({v: 3, t: 'upload_begin', seq, session: selected, name: 'a', size: 1}));
  const part = (seq: number) => f.receive(JSON.stringify({v: 3, t: 'upload_part', seq, offset: 0, data: 'YQ=='}));
  begin(1);
  t.mock.timers.tick(30001);
  assert.deepEqual(f.sent[1], {v: 3, t: 'upload_error', seq: 1});
  part(1);
  f.receive(JSON.stringify({v: 3, t: 'upload_cancel', seq: 2}));
  begin(3);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.sent[2], {v: 3, t: 'upload_ready', seq: 3, offset: 0});
  part(1);
  part(3);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 1);
  assert.deepEqual(f.sent[3], {v: 3, t: 'upload_done', seq: 3, path: '/uploads/a'});
  f.receive(JSON.stringify({v: 3, t: 'input', seq: 1, data: 'YQ'}));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.sent[4], {v: 3, t: 'input_ack', seq: 1, accepted: true});
  f.control.close();
});

test('file control waits for history and rechecks the owner after opening the writer', async () => {
  for (const outcome of ['closed', 'withdrawn', 'granted']) {
    let confirmed = 0, checks = 0;
    const f = fixture(async () => { confirmed++; return true; }, {
      async checkOwner() {
        checks++;
        if (outcome === 'withdrawn') throw new Error('session_incarnation_unavailable');
      },
    });
    f.receive(request);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(confirmed, 0);
    assert.deepEqual(f.sent, []);
    if (outcome === 'closed') f.control.close();
    f.control.historyReady();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(confirmed, outcome === 'closed' ? 0 : 1);
    assert.equal(checks, confirmed);
    if (outcome === 'granted') {
      assert.deepEqual(f.sent, [{v: 3, t: 'interactive_granted', ...selected}]);
    } else {
      assert.deepEqual(f.sent, []);
      assert.deepEqual(f.events, outcome === 'closed' ? [] : ['writer_closed']);
    }
    f.control.close();
  }
});
