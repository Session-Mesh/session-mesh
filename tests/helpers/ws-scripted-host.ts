// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Scripted PTY host shared by the terminal parity suite and its portable fixture regression.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {encode} from '../ptyhost-wire-lib.ts';

export type HostFrame = [string, string];   // kind, payload (latin1)
export type Scenario = {
  name: string;
  query: string;
  path?: string;
  upgrade?: boolean;                 // false: a plain GET, no upgrade headers
  blank?: [string, string];          // [field name, text appended to its value] (a trailing blank)
  reply?: string | null;             // the attach reply's C payload; null: never answer
  listing?: unknown;                 // the answer to {"op": "list"}
  down?: HostFrame[];                // sent by the host right after its reply
  up?: Array<{text: string} | {binary: string}>;   // sent by the browser (binary in hex)
  receipt?: (seq: number) => string; // the host's C answer to each I frame
};
export type Host = {scenario: Scenario; attach: unknown[]; frames: unknown[]; sockets: Set<net.Socket>};

function decodeHostFrame(kind: string, body: Buffer): unknown {
  if (kind === 'C' || kind === 'R' || kind === 'H') {
    try { return [kind, JSON.parse(body.toString('utf8'))]; } catch { return [kind, body.toString('latin1')]; }
  }
  return [kind, body.toString('hex')];
}

export function startHost(socketPath: string, defaultReply: () => string): Promise<{host: Host; server: net.Server}> {
  const host: Host = {scenario: {name: '', query: ''}, attach: [], frames: [], sockets: new Set()};
  const server = net.createServer(socket => {
    // Keep callbacks on an older connection in the context that accepted it.
    const {scenario, attach, frames} = host;
    host.sockets.add(socket);
    socket.on('close', () => host.sockets.delete(socket));
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    let attached = false;
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
        const kind = pending.subarray(0, 1).toString('latin1');
        const body = pending.subarray(5, 5 + pending.readUInt32BE(1));
        pending = pending.subarray(5 + body.length);
        if (attached) {
          frames.push(decodeHostFrame(kind, body));
          if (kind === 'I' && scenario.receipt) {
            socket.write(encode('C', Buffer.from(scenario.receipt(body.readUInt32BE(0)))));
          }
          continue;
        }
        let request: Record<string, unknown> = {};
        try { request = JSON.parse(body.toString('utf8')); } catch { /* answered below */ }
        if (request.op === 'attach' || request.op === 'attach_if') {
          attach.push(request);
          const {reply: answer, down} = scenario;
          if (answer === null) return;   // a host that never answers
          attached = true;
          socket.write(encode('C', Buffer.from(answer ?? defaultReply())));
          for (const [k, payload] of down ?? []) socket.write(encode(k, Buffer.from(payload, 'latin1')));
        } else if (request.op === 'list') {
          socket.end(encode('C', Buffer.from(JSON.stringify(scenario.listing ?? []))));
        } else {
          socket.end(encode('C', Buffer.from(JSON.stringify({ok: false, error: 'unsupported'}))));
        }
      }
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  return new Promise(resolve => server.listen(socketPath, () => resolve({host, server})));
}
