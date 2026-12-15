// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, type Socket} from 'node:net';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ManagedV1PtyWriter} from '../backend/readonly-runner/managed-v1-pty-writer.ts';

function frame(kind: string, value: Buffer | object): Buffer {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(5);
  header.write(kind, 0); header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

async function fixture(onFrame: (kind: string, body: Buffer, socket: Socket) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'managed-writer-'));
  const path = join(dir, 'pty.sock');
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
        const length = pending.readUInt32BE(1);
        const kind = pending.toString('ascii', 0, 1);
        const body = pending.subarray(5, 5 + length);
        pending = pending.subarray(5 + length);
        onFrame(kind, body, socket);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  return {path, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, {recursive: true, force: true});
  }};
}

test('writer uses exact attach, native ACK and a clean lease before the next input', async () => {
  const seen: string[] = [];
  const f = await fixture((kind, body, socket) => {
    seen.push(kind);
    if (kind === 'C') {
      assert.deepEqual(JSON.parse(body.toString()), {op: 'attach_if', name: 'one', created: 12,
        size: 'claim', input_ack_v2: {mode: 'new', created: 12}});
      socket.write(frame('C', {ok: true, pty_capabilities: ['acknowledged_input_v2'],
        input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
      socket.write(frame('D', Buffer.from('discarded-output')));
    } else if (kind === 'I' && body.length > 0) {
      const seq = body.readInt32BE(0);
      socket.write(frame('C', {input_ack: true, seq, created: 12, slot: 1, generation: 2}));
    }
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    assert.equal(await writer.input(1, Buffer.from('a')), true);
    assert.equal(await writer.input(2, Buffer.from('b')), true);
    for (let n = 0; n < 100 && seen.length < 5; n++)
      await new Promise(resolve => setTimeout(resolve, 1));
    assert.deepEqual(seen, ['C', 'I', 'H', 'I', 'H']);
    await assert.rejects(writer.input(2, Buffer.from('again')), /interactive_input_invalid/);
    writer.close();
  } finally { await f.close(); }
});

test('resize succeeds only on its native correlated reply', async () => {
  const seen: string[] = [];
  const f = await fixture((kind, body, socket) => {
    seen.push(kind);
    if (kind === 'C') socket.write(frame('C', {ok: true,
      pty_capabilities: ['acknowledged_input_v2'],
      input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
    if (kind === 'R') {
      assert.deepEqual(JSON.parse(body.toString()), {rows: 24, cols: 80,
        size: 'claim', resize_ack_v1: 1});
      socket.write(frame('S', {rows: 24, cols: 80, owner: 'you'}));
      socket.write(frame('C', {resize_ack_v1: true, accepted: true, seq: 1,
        created: 12, slot: 1, generation: 2}));
    }
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    assert.deepEqual(await writer.resize(24, 80),
      {accepted: true, rows: 24, cols: 80, owner: 'you'});
    assert.deepEqual(seen, ['C', 'R']);
    writer.close();
  } finally { await f.close(); }
});

test('a later native size report cannot replace the geometry captured at resize ACK', async () => {
  const f = await fixture((kind, _body, socket) => {
    if (kind === 'C') socket.write(frame('C', {ok: true,
      pty_capabilities: ['acknowledged_input_v2'],
      input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
    if (kind === 'R') socket.write(Buffer.concat([
      frame('S', {rows: 24, cols: 80, owner: 'you'}),
      frame('C', {resize_ack_v1: true, accepted: true, seq: 1,
        created: 12, slot: 1, generation: 2}),
      frame('S', {rows: 30, cols: 90, owner: 'other'}),
    ]));
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    const reports: unknown[] = [];
    writer.setSizeListener(size => reports.push(size));
    assert.deepEqual(await writer.resize(24, 80),
      {accepted: true, rows: 24, cols: 80, owner: 'you'});
    assert.deepEqual(reports, [{rows: 30, cols: 90, owner: 'other'}]);
    writer.close();
  } finally { await f.close(); }
});

test('a native size report during input remains visible', async () => {
  const f = await fixture((kind, body, socket) => {
    if (kind === 'C') socket.write(frame('C', {ok: true,
      pty_capabilities: ['acknowledged_input_v2'],
      input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
    if (kind === 'I') socket.write(Buffer.concat([
      frame('S', {rows: 40, cols: 120, owner: 'other'}),
      frame('C', {input_ack: true, seq: body.readInt32BE(0),
        created: 12, slot: 1, generation: 2}),
    ]));
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    const reports: unknown[] = [];
    writer.setSizeListener(size => reports.push(size));
    assert.equal(await writer.input(1, Buffer.from('a')), true);
    assert.deepEqual(reports, [{rows: 40, cols: 120, owner: 'other'}]);
    writer.close();
  } finally { await f.close(); }
});

test('native metadata above the render cap does not close an acknowledged writer', async () => {
  const f = await fixture((kind, body, socket) => {
    if (kind === 'C') socket.write(Buffer.concat([
      frame('C', {ok: true, pty_capabilities: ['acknowledged_input_v2'],
        input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}),
      frame('S', {rows: 65535, cols: 1001, owner: 'other'}),
    ]));
    if (kind === 'R') socket.write(frame('C', {resize_ack_v1: true, accepted: false,
      seq: JSON.parse(body.toString()).resize_ack_v1, created: 12, slot: 1, generation: 2}));
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    assert.deepEqual(await writer.resize(24, 80),
      {accepted: false, rows: 65535, cols: 1001, owner: 'other'});
    assert.equal(writer.isOpen(), true);
    writer.close();
  } finally { await f.close(); }
});

test('a refused resize returns the last native size and owner without inventing the requested size', async () => {
  let resizeCount = 0;
  const f = await fixture((kind, body, socket) => {
    if (kind === 'C') socket.write(frame('C', {ok: true,
      pty_capabilities: ['acknowledged_input_v2'],
      input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
    if (kind === 'C') socket.write(frame('S', {rows: 30, cols: 90, owner: 'other'}));
    if (kind === 'R') {
      const request = JSON.parse(body.toString());
      resizeCount++;
      socket.write(frame('C', {resize_ack_v1: true, accepted: false,
        seq: request.resize_ack_v1, created: 12, slot: 1, generation: 2}));
    }
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    assert.deepEqual(await writer.resize(24, 80),
      {accepted: false, rows: 30, cols: 90, owner: 'other'});
    assert.deepEqual(await writer.resize(24, 80),
      {accepted: false, rows: 30, cols: 90, owner: 'other'});
    assert.equal(resizeCount, 2);
    writer.close();
  } finally { await f.close(); }
});

test('a refused resize with no authoritative native size closes the writer', async () => {
  const f = await fixture((kind, body, socket) => {
    if (kind === 'C') socket.write(frame('C', {ok: true,
      pty_capabilities: ['acknowledged_input_v2'],
      input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
    if (kind === 'R') socket.write(frame('C', {resize_ack_v1: true, accepted: false,
      seq: JSON.parse(body.toString()).resize_ack_v1, created: 12, slot: 1, generation: 2}));
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    await assert.rejects(writer.resize(24, 80), /interactive_host_reply_invalid/);
    assert.equal(writer.isOpen(), false);
  } finally { await f.close(); }
});

test('a native ACK cannot confirm a resize without a matching new size notification', async () => {
  const f = await fixture((kind, _body, socket) => {
    if (kind === 'C') {
      socket.write(frame('C', {ok: true, pty_capabilities: ['acknowledged_input_v2'],
        input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
      socket.write(frame('S', {rows: 30, cols: 90, owner: 'other'}));
    }
    if (kind === 'R') socket.write(frame('C', {resize_ack_v1: true, accepted: true,
      seq: 1, created: 12, slot: 1, generation: 2}));
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    await assert.rejects(writer.resize(24, 80), /interactive_host_reply_invalid/);
    assert.equal(writer.isOpen(), false);
  } finally { await f.close(); }
});

test('native close during a size claim never returns stale geometry', async () => {
  const f = await fixture((kind, _body, socket) => {
    if (kind === 'C') {
      socket.write(frame('C', {ok: true, pty_capabilities: ['acknowledged_input_v2'],
        input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
      socket.write(frame('S', {rows: 30, cols: 90, owner: 'other'}));
    }
    if (kind === 'R') socket.write(frame('X', Buffer.alloc(0)));
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    await assert.rejects(writer.resize(24, 80), /interactive_host_closed/);
    assert.equal(writer.isOpen(), false);
  } finally { await f.close(); }
});

test('stale incarnation is refused before a writer can exist', async () => {
  const f = await fixture((kind, _body, socket) => {
    if (kind === 'C') socket.write(frame('C', {ok: true,
      pty_capabilities: ['acknowledged_input_v2'],
      input_ack_v2: {created: 13, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
  });
  try { await assert.rejects(ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12}),
    /interactive_host_refused/); }
  finally { await f.close(); }
});

test('native refusal keeps the input sequence and a malformed reply closes the writer', async () => {
  let inputCount = 0;
  const f = await fixture((kind, body, socket) => {
    if (kind === 'C') socket.write(frame('C', {ok: true,
      pty_capabilities: ['acknowledged_input_v2'],
      input_ack_v2: {created: 12, slot: 1, generation: 2, actor_nonce: 'nonce'}}));
    if (kind === 'I' && body.length) {
      inputCount++;
      socket.write(frame('C', inputCount === 1 ? {input_ack: false, seq: 1,
        reason: 'input_pending', created: 12, slot: 1, generation: 2} :
        {input_ack: true, seq: 2, created: 12, slot: 1, generation: 2}));
    }
  });
  try {
    const writer = await ManagedV1PtyWriter.open(f.path, {name: 'one', created: 12});
    assert.equal(await writer.input(1, Buffer.from('a')), false);
    await assert.rejects(writer.input(2, Buffer.from('b')), /interactive_input_invalid/);
    await assert.rejects(writer.input(1, Buffer.from('a')), /interactive_host_reply_invalid/);
    await assert.rejects(writer.input(1, Buffer.from('a')), /interactive_host_unavailable/);
  } finally { await f.close(); }
});

test('abort before or during native attach never creates a writer', async () => {
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(ManagedV1PtyWriter.open('/no-such-socket',
    {name: 'one', created: 12}, alreadyAborted.signal), /interactive_host_closed/);
  const f = await fixture(() => { /* Keep the native attach greeting pending. */ });
  try {
    const lifetime = new AbortController();
    const opening = ManagedV1PtyWriter.open(f.path,
      {name: 'one', created: 12}, lifetime.signal);
    setTimeout(() => lifetime.abort(), 10);
    await assert.rejects(opening, /interactive_host_closed/);
  } finally { await f.close(); }
});
