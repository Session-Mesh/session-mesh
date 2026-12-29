// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// mesh-web with every optional native group of Front_main.run at once (the test server
// ocaml/web/lifecycle/test/front_all_web.exe). The dispatch refuses to start when a route is bound twice or a
// native handler has no route in the registry, so a server that listens and answers shows the groups share one
// closed route table; an unauthenticated request is refused, not forwarded.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {SideStartupError} from './helpers/bind-retry.ts';
import {Side} from './web-front-sides-lib.ts';
import {accepts, exchange, parseResponse, sleep} from './web-front-lib.ts';

const FRONT_ALL_WEB = nativeProbe('MESH_FRONT_ALL_WEB');

test('every native group binds its routes once', async () => {
  const where = await scratchHome('front-all-', {MESH_WHISPER_URL: undefined});
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  let output = '';
  const child = spawn(FRONT_ALL_WEB, [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  try {
    let listening = false;
    for (let attempt = 0; attempt < 400 && child.exitCode === null; attempt += 1) {
      if (output.includes('mesh-web on') && await accepts(where.port)) { listening = true; break; }
      await sleep(25);
    }
    assert.equal(listening, true, `front_all_web did not listen:\n${output}`);
    const {data} = await exchange(where.port, `GET /api/sessions HTTP/1.1\r\nHost: 127.0.0.1:${where.port}\r\nConnection: close\r\n\r\n`, {quiet: 3000});
    assert.equal(parseResponse(data).status, 401);
    const dictation = await exchange(where.port,
      `GET /api/transcribe/config HTTP/1.1\r\nHost: 127.0.0.1:${where.port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
      {quiet: 3000});
    const reply = parseResponse(dictation.data);
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body.toString('utf8')), {enabled: false, disabled_reason: 'not_configured'});
  } finally {
    if (child.exitCode === null) {
      const closed = new Promise(resolve => child.on('close', resolve));
      child.kill('SIGTERM');
      await closed;
    }
    removeScratch(where.scratch);
  }
});

test('front startup and restart leave an occupied fixture port to its owner', async () => {
  const where = await scratchHome('front-bind-');
  const side = new Side('front', where);
  try {
    for (let start = 0; start < 2; start++) {
      const listener = net.createServer(socket => socket.destroy());
      try {
        await new Promise<void>((resolve, reject) => {
          listener.once('error', reject);
          listener.listen(0, '127.0.0.1', resolve);
        });
        const address = listener.address();
        assert.ok(address && typeof address !== 'string');
        where.port = address.port;
        where.env.MESH_PORT = String(address.port);
        if (start === 0) {
          await assert.rejects(side.startServer(), (error: unknown) =>
            error instanceof SideStartupError && error.bindCollision);
          assert.equal(where.port, address.port);
        }
        await side.startServerOnAvailablePort();
        assert.notEqual(where.port, address.port);
        assert.equal(where.env.MESH_PORT, String(where.port));
        assert.equal(listener.listening, true);
      } finally {
        listener.close();
        await side.stopServer();
      }
    }
  } finally { removeScratch(where.scratch); }
});
