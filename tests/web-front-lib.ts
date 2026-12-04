// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The OCaml front server (mesh-web) for Node tests: started on a free port with its own runtime
// directory, and raw HTTP exchanges with it, byte for byte.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {harnessBackend} from './helpers/harness-backend.ts';
import {REPO, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';

export const MESH_WEB = nativeProbe('MESH_WEB_CMD');
export const MESH_FORWARD_WEB = nativeProbe('MESH_FRONT_FORWARD_WEB');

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

/** mesh-web with `env` (MESH_PORT and the runtime directory set by the caller), once it accepts on `port`. [program]: mesh-web
 * itself by default; MESH_FORWARD_WEB, the same front without the store's owner, forwards the listing and the lifecycle
 * routes (the tests of the forwarding, whose backend is a double or a server.py on its own). */
export async function startFront(env: NodeJS.ProcessEnv, port: number, host = '127.0.0.1', wrap: string[] = [],
  staticDir = path.join(REPO, 'static'), program = MESH_WEB): Promise<Front> {
  let output = '';
  // [wrap]: a command that runs mesh-web (prlimit, to give it a small descriptor limit)
  const [command, ...args] = [...wrap, program, staticDir];
  const child = spawn(command!, args, {env, stdio: ['ignore', 'pipe', 'pipe']});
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

/** Send `request` on a new connection; everything received until the peer closes or `quiet` ms pass without a byte.
 * `first`: how long the first byte may take (by default `quiet`); a loaded machine can answer later than the quiet
 * period that ends an answer already begun. */
export function exchange(port: number, request: string | Buffer, {quiet = 1500, first = quiet, host = '127.0.0.1', end = false} = {}):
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
    const arm = (): void => { clearTimeout(timer); timer = setTimeout(() => finish(false), chunks.length ? quiet : first); };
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

const PYTHON = process.env.MESH_PYTHON || 'python3';

/** server.py with MESH_FRONT=1, once its Unix socket accepts. [frontOwnsState] (by default): also
 * MESH_FRONT_OWNS_STATE=1, as behind mesh-web, which owns the session-request store and the listing's state; false
 * behind a front that forwards them (MESH_FRONT_FORWARD_WEB): server.py then owns them itself. */
export async function startBackendPython(where: Scratch, {frontOwnsState = true}: {frontOwnsState?: boolean} = {}): Promise<ChildProcess> {
  // The pair mesh-web + server.py has no native form: mesh-web alone is what the native backend runs.
  if (harnessBackend() === 'native') {
    throw new Error('MESH_HARNESS_BACKEND=native: this test starts server.py behind mesh-web (MESH_FRONT=1), '
      + 'a Python backend; it needs the python backend');
  }
  const socketPath = backendSocket(where.env.XDG_RUNTIME_DIR!, where.port);
  let output = '';
  const child = spawn(PYTHON, ['server.py'], {cwd: REPO, env: {...where.env, MESH_FRONT: '1', MESH_FRONT_OWNS_STATE: frontOwnsState ? '1' : undefined}, stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const connects = (): Promise<boolean> => new Promise(resolve => {
    const s = net.connect(socketPath, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
  for (let attempt = 0; attempt < 400 && child.exitCode === null; attempt += 1) {
    if (fs.existsSync(socketPath) && await connects()) {
      assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600, 'the backend socket is 0600');
      return child;
    }
    await sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error(`server.py (MESH_FRONT=1) did not listen on ${socketPath}:\n${output}`);
}

const frame = (kind: string, payload: string): Buffer => {
  const body = Buffer.from(payload);
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
};

/** A PTY host that answers `list` with `listing()`, accepts every `attach` (and then holds the
 * connection, sending nothing), and refuses every other request. */
/** Options read at each attach: [beforeAttach] runs before the reply, [down] frames follow it. */
export type HostOptions = {beforeAttach?: () => Promise<void>; down?: [string, string][]};

export function fakePtyHost(socketPath: string, listing: () => unknown[], options: HostOptions = {}): Promise<net.Server> {
  const server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    let attached = false;
    socket.on('data', data => {
      if (attached) return;   // the relay's frames: nothing to answer
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
        const body = pending.subarray(5, 5 + pending.readUInt32BE(1));
        pending = pending.subarray(5 + body.length);
        let request: Record<string, unknown> = {};
        try { request = JSON.parse(body.toString('utf8')); } catch { /* refused below */ }
        if (request.op === 'attach') {
          attached = true;
          void (options.beforeAttach ?? (async () => {}))().then(() => {
            socket.write(frame('C', JSON.stringify({ok: true})));
            for (const [kind, payload] of options.down ?? []) socket.write(frame(kind, payload));
          });
          return;
        }
        socket.end(frame('C', JSON.stringify(request.op === 'list' ? listing() : {ok: false, error: 'unsupported'})));
      }
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  return new Promise(resolve => server.listen(socketPath, () => resolve(server)));
}
