// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import type {Socket} from 'node:net';
import {PtyFrameReader} from '../backend/readonly-runner/frame-reader.ts';

test('PTY frame reader caps its aggregate receive buffer', async () => {
  const socket = new PassThrough() as unknown as Socket;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 16,
    bufferedBytes: 32, pauseAtBytes: 24});
  for (let index = 0; index < 33; index++) socket.emit('data', Buffer.from([0]));
  await assert.rejects(reader.next(), /pty_receive_buffer_too_large/);
  socket.destroy();
});

test('PTY frame reader parses fragmented frames and resumes after consuming buffered data', async () => {
  const socket = new PassThrough() as unknown as Socket;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 16,
    bufferedBytes: 32, pauseAtBytes: 12});
  const frame = () => {
    const bytes = Buffer.alloc(8);
    bytes[0] = 68;
    bytes.writeUInt32BE(3, 1);
    bytes.write('out', 5);
    return bytes;
  };
  const first = frame();
  const second = frame();
  const result = reader.next();
  socket.write(Buffer.concat([first, second]));
  assert.equal(socket.isPaused(), true);
  assert.deepEqual(await result, {kind: 'D', payload: Buffer.from('out')});
  assert.equal(socket.isPaused(), true, 'backpressure keeps the socket paused while a frame remains buffered');
  assert.deepEqual(await reader.next(), {kind: 'D', payload: Buffer.from('out')});
  assert.equal(socket.isPaused(), false, 'consuming buffered data resumes the socket');
  socket.destroy();
});

test('PTY frame reader handles a frame arriving in tiny fragments', async () => {
  const socket = new PassThrough() as unknown as Socket;
  const payloadBytes = 8192;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: payloadBytes,
    bufferedBytes: payloadBytes + 5, pauseAtBytes: payloadBytes + 5});
  const frame = Buffer.alloc(payloadBytes + 5);
  frame[0] = 68;
  frame.writeUInt32BE(payloadBytes, 1);
  const pending = reader.next();
  for (let offset = 0; offset < frame.length; offset++) socket.write(frame.subarray(offset, offset + 1));
  assert.deepEqual(await pending, {kind: 'D', payload: Buffer.alloc(payloadBytes)});
  socket.destroy();
});

test('a returned PTY payload survives compaction and refill', async () => {
  const socket = new PassThrough() as unknown as Socket;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 8,
    bufferedBytes: 16, pauseAtBytes: 8});
  const first = Buffer.alloc(8);
  first[0] = 68;
  first.writeUInt32BE(3, 1);
  first.write('old', 5);
  const partialNext = Buffer.alloc(8);
  partialNext[0] = 68;
  partialNext.writeUInt32BE(8, 1);
  partialNext.write('abc', 5);
  const buffered = Buffer.alloc(16);
  first.copy(buffered);
  partialNext.copy(buffered, first.length);

  const firstRead = reader.next();
  socket.write(buffered.subarray(0, 2));
  await new Promise<void>(resolve => setImmediate(resolve));
  socket.write(buffered.subarray(2));
  const firstPayload = (await firstRead).payload;
  assert.equal(firstPayload.toString(), 'old');

  const secondRead = reader.next();
  socket.write(Buffer.from('defgh'));
  assert.deepEqual(await secondRead, {kind: 'D', payload: Buffer.from('abcdefgh')});
  assert.equal(firstPayload.toString(), 'old', 'refill must not overwrite an earlier payload');
  socket.destroy();
});

test('PTY frame reader returns a common whole frame without a second backing allocation', async () => {
  const socket = new PassThrough() as unknown as Socket;
  const payloadBytes = 64 * 1024;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: payloadBytes,
    bufferedBytes: payloadBytes + 5, pauseAtBytes: payloadBytes + 5});
  const frame = Buffer.alloc(payloadBytes + 5);
  frame[0] = 68;
  frame.writeUInt32BE(payloadBytes, 1);
  frame.fill(0x61, 5);
  const pending = reader.next();
  socket.write(frame);
  const payload = (await pending).payload;
  assert.equal(payload.length, payloadBytes);
  assert.equal(payload.buffer, frame.buffer, 'the payload view should retain only its received frame buffer');
  assert.ok(payload.every(byte => byte === 0x61));
  socket.destroy();
});

test('PTY frame reader resumes when a large partial next frame follows a complete frame', async () => {
  const socket = new PassThrough() as unknown as Socket;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 16,
    bufferedBytes: 32, pauseAtBytes: 12});
  const frame = Buffer.alloc(8);
  frame[0] = 68;
  frame.writeUInt32BE(3, 1);
  frame.write('out', 5);
  const partialNext = Buffer.alloc(8);
  partialNext[0] = 68;
  partialNext.writeUInt32BE(8, 1);
  partialNext.write('par', 5);
  const firstRead = reader.next();
  socket.write(Buffer.concat([frame, partialNext]));
  assert.equal(socket.isPaused(), true);
  assert.deepEqual(await firstRead, {kind: 'D', payload: Buffer.from('out')});
  assert.equal(socket.isPaused(), false, 'a partial next frame needs more bytes to make progress');

  const secondRead = reader.next();
  socket.write(Buffer.from('tial!'));
  assert.deepEqual(await secondRead, {kind: 'D', payload: Buffer.from('partial!')});
  socket.destroy();
});

test('operator quit releases a pending PTY frame read while the socket remains open', async () => {
  const socket = new PassThrough() as unknown as Socket;
  const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 16,
    bufferedBytes: 32, pauseAtBytes: 24});
  const controller = new AbortController();
  const unbind = reader.bindAbort(controller.signal);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = reader.next();
    controller.abort();
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('quit_did_not_release_reader')), 100);
    });
    await assert.rejects(Promise.race([pending, deadline]), /managed_console_closed/);
    assert.equal(socket.destroyed, false, 'no PTY or peer close is required to release the read');
  } finally { if (timeout) clearTimeout(timeout); unbind(); socket.destroy(); }
});

test('losing a foreground peer releases an idle PTY without waiting for SCTP close', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {watchPeerLoss, completedObservationAbort} = await import('../backend/readonly-runner/channel-lifecycle.ts');
  for (const state of ['failed', 'disconnected'] as const) {
    const peer = {connectionState: 'connected' as 'connected' | typeof state, onconnectionstatechange() {}};
    let closing = false;
    const channel = {close() { closing = true; }};
    const signal = watchPeerLoss(peer, channel, true)!;
    const socket = new PassThrough() as unknown as Socket;
    const reader = new PtyFrameReader(socket, {controlFrameBytes: 16, dataFrameBytes: 16,
      bufferedBytes: 32, pauseAtBytes: 24});
    const operator = new AbortController();
    const combined = AbortSignal.any([operator.signal, signal]);
    const unbind = reader.bindAbort(combined);
    try {
      const pending = reader.next();
      peer.onconnectionstatechange();
      assert.equal(signal.aborted, false);
      assert.equal(closing, false);
      peer.connectionState = state;
      peer.onconnectionstatechange();
      if (state === 'disconnected') {
        assert.equal(signal.aborted, false);
        t.mock.timers.tick(12_000);
      }
      assert.equal(signal.aborted, true);
      assert.equal(closing, true);
      await assert.rejects(pending, error => {
        assert.equal(completedObservationAbort(combined, error, false), false);
        assert.equal(completedObservationAbort(combined, error, true), true);
        assert.equal(completedObservationAbort(combined, new Error('pty_stream_ended'), true), false);
        operator.abort();
        assert.equal(completedObservationAbort(operator.signal, error, false), true);
        assert.equal(completedObservationAbort(combined, error, false), false);
        return true;
      });
      assert.equal(watchPeerLoss(peer, channel, false), undefined);
    } finally { unbind(); socket.destroy(); }
  }
});
