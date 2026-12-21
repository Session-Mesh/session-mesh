// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import test from 'node:test';
import {createRunnerUpload, UPLOAD_WINDOW} from '../static/runner-upload-v3.ts';
import {createUploadReceiver} from '../backend/readonly-runner/managed-v1-upload.ts';

const session = {name: 'sample', created: 1.25};
function fixture() {
  const life = new AbortController();
  const state = {current: true, staged: [] as Buffer[], commits: 0, aborted: 0, windows: 0};
  const sender = createRunnerUpload({send(text) {
    queueMicrotask(() => assert.equal(receiver.receive(JSON.parse(text)), true));
  }}, session, life.signal);
  const receiver = createUploadReceiver({send(text) {
    queueMicrotask(() => assert.equal(sender.receive(JSON.parse(text)), true));
  }}, session, {
    async current() { return state.current; },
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

test('selection loss while a file slice is pending discards the upload', async () => {
  const {request, state, life, receiver} = fixture();
  class FileWithLoss extends Blob {
    override slice() {
      life.abort(); receiver.close();
      return super.slice();
    }
  }
  assert.equal((await request(new FileWithLoss(['data']))).status, 503);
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
