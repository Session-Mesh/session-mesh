// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {test} from 'node:test';
import {encode} from './ptyhost-wire-lib.ts';
import {startHost, type Scenario} from './helpers/ws-scripted-host.ts';

test('scripted host keeps connection attribution across scenario resets', {timeout: 10_000}, async () => {
  // Match the existing short Unix-socket scratch policy on macOS.
  const scratch = os.tmpdir().length <= 20 ? os.tmpdir() : '/tmp';
  const root = fs.mkdtempSync(path.join(scratch, 'ws-host-'));
  const socketPath = path.join(root, 'host.sock');
  const {host, server} = await startHost(socketPath, () => JSON.stringify({ok: true}));
  const clients: net.Socket[] = [];
  const connect = async () => {
    const accepted = once(server, 'connection');
    const socket = net.connect(socketPath);
    clients.push(socket);
    await once(socket, 'connect');
    await accepted;
    return socket;
  };
  const exchange = (socket: net.Socket, frames: Buffer): Promise<unknown> => new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    const cleanup = () => { socket.off('data', received); socket.off('error', failed); socket.off('close', closed); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const closed = () => failed(new Error('scripted host closed before its reply'));
    const received = (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      if (pending.length < 5 || pending.length < 5 + pending.readUInt32BE(1)) return;
      cleanup();
      try { resolve(JSON.parse(pending.subarray(5, 5 + pending.readUInt32BE(1)).toString('utf8'))); }
      catch (error) { reject(error); }
    };
    socket.on('data', received); socket.once('error', failed); socket.once('close', closed);
    socket.write(frames);
  });
  const control = (value: unknown) => encode('C', Buffer.from(JSON.stringify(value)));
  const input = (seq: number) => { const body = Buffer.alloc(4); body.writeUInt32BE(seq); return encode('I', body); };
  const scenario = (name: string): Scenario => ({name, query: '', reply: JSON.stringify({attached: name}),
    listing: [{name}], receipt: seq => JSON.stringify({receipt: name, seq})});
  try {
    host.scenario = scenario('A'); host.attach = []; host.frames = [];
    const a = await connect();
    assert.deepEqual(await exchange(a, control({op: 'attach', name: 'A'})), {attached: 'A'});
    assert.deepEqual(await exchange(a, Buffer.concat([encode('D', Buffer.from('a')), input(1)])), {receipt: 'A', seq: 1});
    const aAttach = host.attach, aFrames = host.frames;
    assert.equal(aFrames.length, 2);
    host.scenario = scenario('B'); host.attach = []; host.frames = [];
    const b = await connect();
    assert.deepEqual(await exchange(b, control({op: 'attach_if', name: 'B'})), {attached: 'B'});
    assert.deepEqual(await exchange(b, input(2)), {receipt: 'B', seq: 2});
    assert.deepEqual(await exchange(a, Buffer.concat([encode('D', Buffer.from('a')), input(3)])), {receipt: 'A', seq: 3});
    assert.deepEqual(aFrames, [['D', '61'], ['I', '00000001'], ['D', '61'], ['I', '00000003']]);
    assert.deepEqual(host.frames, [['I', '00000002']]);
    assert.deepEqual(aAttach, [{op: 'attach', name: 'A'}]);
    assert.deepEqual(host.attach, [{op: 'attach_if', name: 'B'}]);
    const list = await connect();
    assert.deepEqual(await exchange(list, control({op: 'list'})), [{name: 'B'}]);
  } finally {
    for (const socket of clients) socket.destroy();
    for (const socket of host.sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(root, {recursive: true, force: true});
  }
});
