// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, Side, http} from './web-front-sides-lib.ts';

type Listing = {ptyhost: boolean; mesh: {name: string; created: number; kind: string}[]};

test('a natively launched shell relays WebSocket output and resize until it is stopped', {timeout: 120_000}, async () => {
  const front = new Side('front', await scratchHome('front-new-ws-', {MESH_MESH_HISTORY_CMD: HISTORY}));
  const name = 'native-shell';
  const listing = async (): Promise<Listing> => {
    const response = await front.send(http('GET', '/api/sessions', front.token));
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body) as Listing;
  };

  try {
    fs.mkdirSync(front.where.confDir, {recursive: true, mode: 0o700});
    front.token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(front.where.confDir, 'token'), `${front.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(front.where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(front.where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [front.where.home], enabled_agents: ['claude']}));
    front.where.env.MESH_LAUNCH_SETTINGS = settings;
    await front.startHost();
    await front.startServer();

    const body = JSON.stringify({preset: 'shell', name, cwd: front.where.home});
    const launched = await front.send(http('POST', '/api/new', front.token, body));
    assert.equal(launched.status, 200, launched.body);
    assert.deepEqual(JSON.parse(launched.body), {id: name});

    await waitFor('the shell appears on the public listing', 10000, async () =>
      (await listing()).mesh.some(session => session.name === name));
    const listed = await listing();
    assert.equal(listed.ptyhost, true);
    const session = listed.mesh.find(entry => entry.name === name);
    assert.ok(session, 'the launched shell is listed');
    assert.equal(session.kind, 'mesh');
    assert.equal(session.created, (await front.listed()).get(name), 'the listing describes the real PTY incarnation');

    const address = `127.0.0.1:${front.where.port}`;
    const socket = new WebSocket(`ws://${address}/ws/${name}?rows=30&cols=90`, {
      headers: {Authorization: `Bearer ${front.token}`, Origin: `http://${address}`},
    });
    socket.binaryType = 'arraybuffer';
    let output = '';
    // `stty size` prints "ROWS COLS" on a line of its own, but a login profile may end the line before it with a
    // terminal sequence (an OSC ended by BEL or ST) instead of a newline: match the numbers, not what precedes them.
    const sized = (rows: number, cols: number): boolean => new RegExp(`(?<![0-9])${rows} ${cols}\\r?\\n`).test(output);
    socket.addEventListener('message', event => {
      if (event.data instanceof ArrayBuffer) output += Buffer.from(event.data).toString('utf8');
    });
    try {
      await waitFor('the WebSocket handshake', 10000, () => socket.readyState !== WebSocket.CONNECTING);
      assert.equal(socket.readyState, WebSocket.OPEN);
      socket.send(Buffer.from("printf 'WS''OK\\n'\r"));
      await waitFor('output from the shell', 10000, () => output.includes('WSOK'));
      socket.send(Buffer.from('stty size\r'));
      await waitFor('the initial terminal size', 10000, () => sized(30, 90));
      socket.send(JSON.stringify({t: 'r', rows: 31, cols: 91}));
      socket.send(Buffer.from('stty size\r'));
      await waitFor('the resized terminal size', 10000, () => sized(31, 91));
    } finally {
      socket.close();
      await waitFor('the WebSocket closing', 5000, () => socket.readyState === WebSocket.CLOSED);
    }

    const stopped = await front.send(http('POST', `/api/kill/${name}`, front.token, JSON.stringify({created: session.created})));
    assert.equal(stopped.status, 200, stopped.body);
    await waitFor('the stopped incarnation leaves the listing and the PTY host', 10000, async () =>
      !(await listing()).mesh.some(entry => entry.name === name) && !(await front.listed()).has(name));
  } finally {
    await front.stopServer().catch(() => undefined);
    await front.stopHost().catch(() => undefined);
    removeScratch(front.where.scratch);
  }
});
