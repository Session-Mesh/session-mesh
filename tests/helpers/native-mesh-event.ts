// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The event the native agent hook relay (mesh-event, MESH_EVENT_CMD in tests/native-probes.txt) posts for one
// hook invocation, read on a loopback HTTP listener that answers 200. Shared by the per-agent hook tests.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import {nativeProbe} from '../native-probe.ts';

const TOKEN = 'ms1.alpha.' + '0'.repeat(32) + '.' + '0'.repeat(64);

/** The JSON body mesh-event posts for `args` with `input` on its standard input, or null when it posts nothing. */
export async function relayed(args: string[], input: string): Promise<Record<string, unknown> | null> {
  const requests: {method: string | undefined; url: string | undefined; authorization: string | undefined; body: string}[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      requests.push({method: req.method, url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8')});
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end('{}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(nativeProbe('MESH_EVENT_CMD'), args, {cwd: os.tmpdir(), stdio: ['pipe', 'ignore', 'ignore'],
        env: {PATH: process.env.PATH, LANG: 'C.UTF-8', MESH_SESSION_TOKEN: TOKEN, MESH_PORT: String(port)}});
      const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
      child.on('error', reject);
      child.stdin.on('error', () => undefined);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`mesh-event exited with code ${code} and signal ${signal}`));
      });
      child.stdin.end(input);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  if (requests.length > 1) throw new Error(`mesh-event posted ${requests.length} events`);
  if (requests.length === 0) return null;
  const request = requests[0]!;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/api/event');
  assert.equal(request.authorization, `MeshSession ${TOKEN}`);
  const event = JSON.parse(request.body) as Record<string, unknown>;
  assert.equal(typeof event.at, 'number');
  return event;
}
