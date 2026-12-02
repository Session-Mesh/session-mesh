// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The deployed pair for the differential tests: server.py behind the front (MESH_FRONT=1 and MESH_FRONT_OWNS_STATE=1,
// on its Unix socket) and mesh-web itself (MESH_WEB_CMD, the production composition: the store's owner, the native
// listing, History and the rest) on the configuration directory of one scratch home. The oracle, server.py on its
// own, runs on another scratch home: the store's lock refuses two owners of one directory.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import {REPO, stopServer, type Scratch} from './mesh-server-lib.ts';
import {backendSocket, MESH_WEB, parseResponse, startBackendPython, startFront, type Front} from './web-front-lib.ts';

export type Pair = Front & {backend: ChildProcess};

/** server.py behind, then mesh-web on `where` (its token written by the caller); stop() stops both. */
export async function startRealPair(where: Scratch, staticDir = path.join(REPO, 'static'), wrap: string[] = []): Promise<Pair> {
  const backend = await startBackendPython(where);
  let front: Front;
  try {
    front = await startFront(where.env, where.port, '127.0.0.1', wrap, staticDir, MESH_WEB);
  } catch (error) {
    await stopServer(backend).catch(() => undefined);
    throw error;
  }
  const stop = async (): Promise<void> => {
    await front.stop();
    await stopServer(backend).catch(() => undefined);
  };
  return {...front, stop, backend};
}

/** The routes server.py behind the front binds: each `method pattern` (python-routes.txt) whose OPTIONS on its own
 * socket answers 405 (bound, not for this method) rather than 404. */
export async function boundBehind(where: Scratch, token: string, routes: [string, string][]): Promise<string[]> {
  const socketPath = backendSocket(where.env.XDG_RUNTIME_DIR!, where.port);
  const bound: string[] = [];
  for (const [method, pattern] of routes) {
    if (method === 'STATIC') continue;
    const target = pattern.replace(/\{[^}]+\}/g, 'none-such');
    const status = await new Promise<number>((resolve, reject) => {
      let head = '';
      const socket = net.connect(socketPath, () =>
        socket.write(`OPTIONS ${target} HTTP/1.1\r\nHost: mesh.test\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
      socket.on('data', chunk => { head += chunk.toString('latin1'); });
      socket.on('error', reject);
      socket.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0)));
    });
    if (status === 405) bound.push(`${method} ${pattern}`);
  }
  return bound;
}

/** Prove that server.py is live on its socket while requests to mesh-web are compared with the standalone oracle. */
export async function assertBackendBehind(where: Scratch, token: string): Promise<void> {
  const socketPath = backendSocket(where.env.XDG_RUNTIME_DIR!, where.port);
  const data = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(socketPath, () => socket.write(
      `GET /api/transcribe/config HTTP/1.1\r\nHost: mesh.test\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`));
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => resolve(Buffer.concat(chunks)));
  });
  const answer = parseResponse(data);
  assert.equal(answer.status, 200, `server.py answers on its socket: ${answer.body.toString('utf8')}`);
}
