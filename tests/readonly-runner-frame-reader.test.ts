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
  socket.write(Buffer.alloc(33));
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
