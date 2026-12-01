// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Differential harness for the command-line clients ported from Python (mesh-event, mesh-rename,
// mesh-attach): the same arguments, environment and input go to the real Python script (run with
// `python3 -I` from a scratch directory outside the repository) and to the native program, and
// everything a caller can observe is compared: exit status, standard output and error, and what a
// stub local mesh received.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const REPO = path.resolve(import.meta.dirname, '..', '..');
const PYTHON = process.env.MESH_PYTHON || 'python3';

export type Implementation = {label: 'python' | 'native'; argv: string[]};

export function implementations(script: string, native: string): Implementation[] {
  return [
    {label: 'python', argv: [PYTHON, '-I', path.join(REPO, 'bin', script)]},
    {label: 'native', argv: [native]},
  ];
}

export type Result = {status: number | null; signal: string | null; stdout: string; stderr: string; ms: number};

export type RunOptions = {env?: NodeJS.ProcessEnv; input?: string | Buffer; cwd?: string; timeoutMs?: number};

/** The environment of a run: nothing of the caller's MESH_* variables, no proxy, a fixed locale. */
export function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR']) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.LANG = 'C.UTF-8';
  env.COLUMNS = '80';
  env.NO_COLOR = '1';
  return {...env, ...extra};
}

export function run(impl: Implementation, args: string[], options: RunOptions = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const [command, ...prefix] = impl.argv;
    const child = spawn(command!, [...prefix, ...args], {
      cwd: options.cwd ?? os.tmpdir(), env: options.env ?? cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 20000);
    child.on('error', reject);
    child.stdin.on('error', () => undefined);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({status, signal, stdout: Buffer.concat(out).toString('latin1'),
        stderr: Buffer.concat(err).toString('latin1'), ms: Date.now() - started});
    });
    child.stdin.end(options.input ?? '');
  });
}

// ---------------------------------------------------------------- a stub local mesh (HTTP)

export type Seen = {method: string; url: string; authorization: string | undefined; contentType: string | undefined; body: string};
export type Reply = {status?: number; body?: string; headers?: Record<string, string>; delayMs?: number; destroy?: boolean};

export type Stub = {port: number; seen: Seen[]; reply: Reply | ((request: Seen) => Reply); close(): Promise<void>};

export async function startStub(): Promise<Stub> {
  const stub: Stub = {port: 0, seen: [], reply: {status: 200, body: '{}'}, close: async () => undefined};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const seen: Seen = {method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization,
        contentType: req.headers['content-type'], body: Buffer.concat(chunks).toString('latin1')};
      stub.seen.push(seen);
      const reply = typeof stub.reply === 'function' ? stub.reply(seen) : stub.reply;
      const answer = () => {
        if (reply.destroy) { req.socket.destroy(); return; }
        res.writeHead(reply.status ?? 200, reply.headers ?? {});
        res.end(reply.body ?? '');
      };
      if (reply.delayMs) setTimeout(answer, reply.delayMs); else answer();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  stub.port = (server.address() as net.AddressInfo).port;
  stub.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  return stub;
}

/** A loopback port nothing listens on. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

export function scratchDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------- a stub PTY host (framed, Unix socket)

export type HostSession = {name: string; pid: number; cwd?: string; attached?: number; created?: number; [key: string]: unknown};

/** What the stub does with one connection once it has read a request. */
export type HostAnswer =
  | {reply: unknown}                 // a control frame carrying this JSON
  | {raw: Buffer}                    // these bytes, as they are
  | {close: true}                    // close without answering
  | {silent: true};                  // keep the connection, say nothing

export type PtyHostStub = {
  runtime: string; socket: string; requests: Array<Record<string, unknown>>;
  answer: (request: Record<string, unknown>) => HostAnswer;
  /** After an attach reply: frames to send, in order, then (optionally) close. */
  stream: Array<{kind: string; payload: Buffer | string} | Buffer> | undefined;
  received: Array<{kind: string; payload: Buffer}>;
  closeAfterStream: boolean;
  /** Once this says yes of what was received, the stub sends the end of the session. */
  endWhen: ((received: Array<{kind: string; payload: Buffer}>) => boolean) | undefined;
  close(): Promise<void>;
};

export function frame(kind: string, payload: Buffer | string): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const head = Buffer.alloc(5);
  head.write(kind, 0, 1, 'latin1');
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

export async function startPtyHost(sessions: HostSession[], root: string): Promise<PtyHostStub> {
  const runtime = path.join(root, 'run');
  fs.mkdirSync(path.join(runtime, 'session-mesh'), {recursive: true, mode: 0o700});
  const socket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
  const stub: PtyHostStub = {
    runtime, socket, requests: [], stream: undefined, received: [], closeAfterStream: false, endWhen: undefined,
    answer: request => ({reply: request.op === 'list' ? sessions : {ok: true}}),
    close: async () => undefined,
  };
  const open = new Set<net.Socket>();
  const server = net.createServer(connection => {
    open.add(connection);
    connection.on('close', () => open.delete(connection));
    let buffer = Buffer.alloc(0);
    let attached = false;
    connection.on('error', () => undefined);
    connection.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 5) return;
        const length = buffer.readUInt32BE(1);
        if (buffer.length < 5 + length) return;
        const kind = String.fromCharCode(buffer[0]!);
        const payload = buffer.subarray(5, 5 + length);
        buffer = buffer.subarray(5 + length);
        if (attached) {
          stub.received.push({kind, payload});
          if (stub.endWhen?.(stub.received)) { connection.write(frame('X', '')); stub.endWhen = undefined; }
          continue;
        }
        if (kind !== 'C') continue;
        const request = JSON.parse(payload.toString()) as Record<string, unknown>;
        stub.requests.push(request);
        const answer = stub.answer(request);
        if ('close' in answer) { connection.destroy(); return; }
        if ('silent' in answer) continue;
        if ('raw' in answer) { connection.write(answer.raw); continue; }
        connection.write(frame('C', JSON.stringify(answer.reply)));
        if (request.op === 'attach') {
          attached = true;
          for (const item of stub.stream ?? []) connection.write(Buffer.isBuffer(item) ? item : frame(item.kind, item.payload));
          if (stub.closeAfterStream) setTimeout(() => connection.destroy(), 50);
        }
      }
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  stub.close = () => new Promise(resolve => { server.close(() => resolve()); for (const socket of open) socket.destroy(); });
  return stub;
}
