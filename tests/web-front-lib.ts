// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The OCaml front server (mesh-web) for Node tests: started on a free port with its own runtime
// directory, and raw HTTP exchanges with it, byte for byte.
import {type ChildProcess, spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {REPO} from './mesh-server-lib.ts';

export const MESH_WEB = process.env.MESH_WEB_CMD || path.join(REPO, 'ocaml/_build/default/web/mesh_web_main.exe');

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Where server.py listens with MESH_FRONT=1, and where mesh-web connects: <runtime>/session-mesh/web-<port>.sock. */
export function backendSocket(runtime: string, port: number): string {
  return path.join(runtime, 'session-mesh', `web-${port}.sock`);
}

export function accepts(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({host, port}, () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
}

export type Front = {child: ChildProcess; output: () => string; stop: () => Promise<void>};

/** mesh-web with `env` (MESH_PORT and the runtime directory set by the caller), once it accepts on `port`. */
export async function startFront(env: NodeJS.ProcessEnv, port: number, host = '127.0.0.1'): Promise<Front> {
  let output = '';
  const child = spawn(MESH_WEB, [], {env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise(resolve => child.on('close', resolve));
    child.kill('SIGTERM');
    await closed;
  };
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) break;
    if (output.includes('mesh-web on') && await accepts(port, host)) return {child, output: () => output, stop};
    await sleep(25);
  }
  await stop();
  throw new Error(`mesh-web did not listen:\n${output}`);
}

/** Send `request` on a new connection; everything received until the peer closes or `quiet` ms pass without a byte. */
export function exchange(port: number, request: string | Buffer, {quiet = 1500, host = '127.0.0.1', end = false} = {}):
  Promise<{data: Buffer; closed: boolean}> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    const socket = net.connect({host, port}, () => {
      socket.write(request);
      if (end) socket.end();
      arm();
    });
    const finish = (closed: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve({data: Buffer.concat(chunks), closed});
    };
    const arm = (): void => { clearTimeout(timer); timer = setTimeout(() => finish(false), quiet); };
    socket.on('data', chunk => { chunks.push(chunk); arm(); });
    socket.on('end', () => finish(true));
    socket.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') finish(true); else reject(error);
    });
  });
}

export type Parsed = {status: number; reason: string; headers: [string, string][]; body: Buffer; rest: Buffer};

/** One HTTP/1.1 response from the start of `data`: its head, its body by its framing (chunked decoded), and what follows. */
export function parseResponse(data: Buffer, head = false): Parsed {
  const end = data.indexOf('\r\n\r\n');
  if (end < 0) throw new Error(`no complete head in ${JSON.stringify(data.toString('latin1'))}`);
  const lines = data.subarray(0, end).toString('latin1').split('\r\n');
  const status = /^HTTP\/1\.[01] (\d{3}) ?(.*)$/.exec(lines[0]!);
  if (!status) throw new Error(`bad status line ${lines[0]}`);
  const headers = lines.slice(1).map(line => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()] as [string, string];
  });
  const get = (name: string): string | undefined => headers.find(([n]) => n === name)?.[1];
  let at = end + 4;
  const code = Number(status[1]);
  if (head || code === 204 || code === 304 || (code >= 100 && code < 200))
    return {status: code, reason: status[2]!, headers, body: Buffer.alloc(0), rest: data.subarray(at)};
  if (get('transfer-encoding')?.toLowerCase() === 'chunked') {
    const parts: Buffer[] = [];
    for (;;) {
      const lineEnd = data.indexOf('\r\n', at);
      if (lineEnd < 0) throw new Error('truncated chunked body');
      const size = parseInt(data.subarray(at, lineEnd).toString('latin1'), 16);
      at = lineEnd + 2;
      if (size === 0) {
        const trailerEnd = data.indexOf('\r\n', at);
        if (trailerEnd < 0) throw new Error('truncated chunked body');
        at = trailerEnd + 2;
        break;
      }
      if (data.length < at + size + 2) throw new Error('truncated chunked body');
      parts.push(data.subarray(at, at + size));
      at += size + 2;
    }
    return {status: code, reason: status[2]!, headers, body: Buffer.concat(parts), rest: data.subarray(at)};
  }
  const length = get('content-length');
  if (length !== undefined) {
    const n = Number(length);
    if (data.length < at + n) throw new Error(`truncated body: ${data.length - at} of ${n}`);
    return {status: code, reason: status[2]!, headers, body: data.subarray(at, at + n), rest: data.subarray(at + n)};
  }
  return {status: code, reason: status[2]!, headers, body: data.subarray(at), rest: Buffer.alloc(0)};
}

/** A private runtime directory (0700) under `scratch`. */
export function runtimeDir(scratch: string): string {
  const runtime = path.join(scratch, 'run');
  fs.mkdirSync(path.join(runtime, 'session-mesh'), {recursive: true, mode: 0o700});
  fs.chmodSync(runtime, 0o700);
  return runtime;
}
