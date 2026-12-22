// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createUploadBatch} from '../static/pane-actions.ts';
import {createDocumentReader} from '../static/runner-document-v3.ts';
import {transportErrorKind} from '../static/transport-contract.ts';
import {createRunnerUpload, UPLOAD_WINDOW} from '../static/runner-upload-v3.ts';
import {createUploadReceiver} from '../backend/readonly-runner/managed-v1-upload.ts';

const session = {name: 'sample', created: 1.25};
function fixture(afterCommit?: "withdraw" | "unavailable") {
  const life = new AbortController();
  const state = {current: true, staged: [] as Buffer[], commits: 0, aborted: 0, windows: 0};
  const sender = createRunnerUpload({send(text) {
    queueMicrotask(() => assert.equal(receiver.receive(JSON.parse(text)), true));
  }}, session, life.signal);
  const receiver = createUploadReceiver({send(text) {
    queueMicrotask(() => assert.equal(sender.receive(JSON.parse(text)), true));
  }}, session, {
    async current() {
      if (state.commits && afterCommit === 'unavailable') throw new Error('offline');
      return state.current && !(state.commits && afterCommit === 'withdraw');
    },
    async begin(name, size) {
      assert.equal(name, 'notes à jour.md');
      return {
        async append(bytes) {
          assert.ok(bytes.length <= UPLOAD_WINDOW);
          state.windows++;
          state.staged.push(bytes);
        },
        async commit() {
          state.commits++;
          assert.equal(Buffer.concat(state.staged).length, size);
          return '/uploads/notes.md';
        },
        abort() { state.aborted++; },
      };
    },
  });
  const request = (body: Blob) => sender.request('/api/upload?name=notes%20%C3%A0%20jour.md', {method: 'POST', body});
  return {state, request, receiver, sender, life};
}

test('selected upload commits a binary file once and returns the stored path', async () => {
  const {request, state} = fixture();
  const bytes = Buffer.alloc(UPLOAD_WINDOW * 2 + 17, 0xfd);
  const pending = request(new Blob([bytes]));
  assert.equal((await request(new Blob(['busy']))).status, 503);
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {path: '/uploads/notes.md'});
  assert.equal(state.commits, 1);
  assert.equal(state.windows, 3);
  assert.deepEqual(Buffer.concat(state.staged), bytes);
});

test('committed upload acknowledges storage without disclosing a withdrawn path', async () => {
  for (const reason of ['withdraw', 'unavailable'] as const) {
    const {request, state} = fixture(reason);
    const response = await request(new Blob(['saved']));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {committed: true});
    assert.equal(state.commits, 1);
    assert.equal(state.aborted, 0);
  }
});

test('mixed upload batch keeps only confirmed paths available for insertion', () => {
  const batch = createUploadBatch(['first', 'second', 'third']);
  assert.equal(batch.finish(batch.next()!, {path: '/uploads/first'}), true);
  assert.equal(batch.finish(batch.next()!, {committed: true}), true);
  assert.equal(batch.finish(batch.next()!, {error: 'interrupted'}), true);
  assert.equal(batch.complete, true);
  assert.equal(batch.next(), null);
  assert.deepEqual(batch.items.map(i => i.status), ['uploaded', 'stored', 'error']);
  assert.deepEqual(batch.items.map(i => i.path), ['/uploads/first', null, null]);
});

test('selection loss while a file slice is pending discards the upload', async () => {
  const {request, state, life, receiver} = fixture();
  class FileWithLoss extends Blob {
    override slice() {
      life.abort(); receiver.close();
      return super.slice();
    }
  }
  await assert.rejects(request(new FileWithLoss(['data'])), e => transportErrorKind(e) === 'unavailable');
  assert.equal(state.aborted, 1);
  assert.equal(state.commits, 0);
});

test('withdrawn authority before a write leaves no stored path', async () => {
  const {request, state} = fixture();
  class FileWithRevocation extends Blob {
    override slice() {
      state.current = false;
      return super.slice();
    }
  }
  assert.equal((await request(new FileWithRevocation(['data']))).status, 503);
  assert.equal(state.windows, 0);
  assert.equal(state.aborted, 1);
  assert.equal(state.commits, 0);
});

test('a different incarnation, an empty body or a path as a name cannot start storage', async () => {
  const {sender, receiver, request, state} = fixture();
  assert.equal(receiver.receive({v: 3, t: 'upload_begin', seq: 1, session: {...session, created: 2},
    name: 'notes à jour.md', size: 2}), false);
  assert.equal((await request(new Blob([]))).status, 400);
  assert.equal((await sender.request('/api/upload?name=dir%2Fnote', {method: 'POST', body: new Blob(['x'])})).status, 400);
  assert.equal(state.windows, 0);
});

test('request cancellation rejects before or during a transfer and releases the slot', async () => {
  const frames: string[] = [];
  const sender = createRunnerUpload({send: text => frames.push(JSON.parse(text).t)}, session, new AbortController().signal);
  const request = (signal: AbortSignal) => sender.request('/api/upload?name=item', {method: 'POST', body: new Blob(['x']), signal});
  await assert.rejects(request(AbortSignal.abort()), {name: 'AbortError'});
  assert.deepEqual(frames, []);
  for (let i = 0; i < 2; i++) {
    const controller = new AbortController();
    const pending = request(controller.signal);
    controller.abort();
    await assert.rejects(pending, {name: 'AbortError'});
  }
  assert.deepEqual(frames, ['upload_begin', 'upload_cancel', 'upload_begin', 'upload_cancel']);
});

test('selection loss while opening storage aborts the sink before advertising a window', async () => {
  const replies: string[] = [];
  let live = true;
  let aborted = 0;
  const receiver = createUploadReceiver({send: text => replies.push(JSON.parse(text).t)}, session, {
    async current() { return live; },
    async begin() {
      live = false;
      return {async append() { assert.fail(); }, async commit() { throw Error('unexpected commit'); }, abort() { aborted++; }};
    },
  });
  assert.equal(receiver.receive({v: 3, t: 'upload_begin', seq: 1, session, name: 'item', size: 1}), true);
  await new Promise(resolve => setImmediate(resolve));
  receiver.close();
  assert.equal(aborted, 1);
  assert.deepEqual(replies, ['upload_error']);
});

for (const kind of ['document', 'upload'] as const) {
  test(kind + ' rejects local failures, releases its slot and keeps remote refusals distinct', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const life = new AbortController();
    const frames: string[] = [];
    let fail = true;
    const channel = {send(text: string) {
      frames.push(JSON.parse(text).t);
      if (fail) throw new Error('disconnected');
    }};
    const transfer = kind === 'document' ? createDocumentReader(channel, session, life.signal)
      : createRunnerUpload(channel, session, life.signal);
    const request = () => kind === 'document'
      ? transfer.request('/view/runner-document/' + 'a'.repeat(32) + '?raw=1')
      : transfer.request('/api/upload?name=test.md', {method: 'POST', body: new Blob(['a'])});
    await assert.rejects(request(), e => transportErrorKind(e) === 'network');
    fail = false;
    const pending = request();
    t.mock.timers.tick(30001);
    await assert.rejects(pending, e => transportErrorKind(e) === 'network');
    assert.equal(frames.at(-1), kind + '_cancel');
    const refused = request();
    transfer.receive({v: 3, t: kind + '_error', seq: 3, reason: 'unavailable'});
    assert.equal((await refused).status, 503);
    const last = request();
    life.abort();
    await assert.rejects(last, e => transportErrorKind(e) === 'unavailable');
    await assert.rejects(request(), e => transportErrorKind(e) === 'unavailable');
  });
}

test('a late receipt after timeout cannot supply the path for the next attachment', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const sent: {t: string; seq: number}[] = [];
  const upload = createRunnerUpload({send(text) { sent.push(JSON.parse(text)); }},
    session, new AbortController().signal);
  const send = async (seq: number) => {
    const result = upload.request('/api/upload?name=notes.md', {method: 'POST', body: new Blob(['a'])});
    upload.receive({v: 3, t: 'upload_ready', seq, offset: 0});
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(sent.at(-1)?.t, 'upload_part');
    assert.equal(sent.at(-1)?.seq, seq);
    return {result};
  };

  const first = await send(1);
  t.mock.timers.tick(30_001);
  await assert.rejects(first.result, error => transportErrorKind(error) === 'network');
  const second = await send(2);
  upload.receive({v: 3, t: 'upload_done', seq: 1, path: '/uploads/first.md'});
  upload.receive({v: 3, t: 'upload_done', seq: 2, path: '/uploads/second.md'});
  assert.deepEqual(await (await second.result).json(), {path: '/uploads/second.md'});
  assert.deepEqual(sent.map(row => [row.t, row.seq]), [
    ['upload_begin', 1], ['upload_part', 1], ['upload_cancel', 1],
    ['upload_begin', 2], ['upload_part', 2],
  ]);
});
