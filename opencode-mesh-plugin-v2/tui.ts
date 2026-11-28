// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {createConnection, createServer} from 'node:net';
import {lstatSync} from 'node:fs';
import {dirname, isAbsolute} from 'node:path';
import {observeSessionComposer} from './composer.ts';

type RouteContext = Parameters<typeof observeSessionComposer>[0] & {
  client?: {session: {inbox: {list(input: {sessionID: string}): Promise<unknown>}}};
  data?: {session: {
    get(id: string): unknown;
    family(id: string): string[];
    status(id: string): 'idle' | 'running';
  }};
};

export function serveOpenCodeRoute(address: string, context: RouteContext) {
  if (!isAbsolute(address)) return null;
  try {
    const directory = lstatSync(dirname(address));
    if (!directory.isDirectory() || directory.uid !== process.geteuid?.() || (directory.mode & 0o077)) return null;
  } catch { return null; }
  const server = createServer(async socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(500, () => socket.destroy());
    let current: string | null = null;
    let activity: "idle" | "running" | "pending" | null = null;
    try {
      const route = context.ui.router.current();
      if (route.type === 'session' && typeof route.sessionID === 'string'
          && /^ses_[A-Za-z0-9]{1,96}$/.test(route.sessionID)) {
        current = route.sessionID;
        const sessions = context.data?.session;
        if (sessions?.get(current)) {
          const statuses = [current, ...sessions.family(current)].map(id => sessions.status(id));
          if (statuses.includes('running')) activity = 'running';
          else if (statuses.every(status => status === 'idle')) {
            const pending = await context.client?.session.inbox.list({sessionID: current});
            const latest = context.ui.router.current();
            if (latest.type !== 'session' || latest.sessionID !== current) current = null;
            else if ([current, ...sessions.family(current)].some(id => sessions.status(id) === 'running'))
              activity = 'running';
            else if (Array.isArray(pending)) activity = pending.length ? 'pending' : 'idle';
          }
        }
      }
    } catch { /* TUI route is unavailable during startup or shutdown. */ }
    if (!socket.destroyed) socket.end(JSON.stringify({session: current, activity}) + '\n');
  });
  server.maxConnections = 8;
  server.on('error', () => server.close());
  server.listen(address).unref();
  return server;
}

export default {
  id: 'session-mesh-resume',
  setup(context: RouteContext) {
    const routeAddress = process.env.MESH_OPENCODE_ROUTE_SOCKET;
    if (routeAddress) serveOpenCodeRoute(routeAddress, context);
    const address = process.env.MESH_OPENCODE_RESUME_SOCKET;
    const expected = process.env.MESH_OPENCODE_RESUME_SESSION;
    const operation = process.env.MESH_OPENCODE_RESUME_OPERATION;
    if (!address || !isAbsolute(address) || !expected?.match(/^ses_[A-Za-z0-9]+$/)
        || !operation?.match(/^[A-Za-z0-9_-]{16,96}$/)) return;

    observeSessionComposer(context, expected, session => {
      const deadline = performance.now() + 15_000;
      const frame = JSON.stringify({operation, session}) + '\n';
      const send = () => {
        const route = context.ui.router.current();
        const remaining = deadline - performance.now();
        if (remaining <= 0 || route.type !== 'session' || route.sessionID !== session) return;
        const socket = createConnection({path: address});
        let answer = '';
        socket.setEncoding('utf8');
        socket.on('error', () => socket.destroy());
        socket.setTimeout(Math.min(1_500, remaining), () => socket.destroy());
        socket.once('connect', () => socket.write(frame));
        socket.on('data', chunk => {
          answer += chunk;
          if (answer.length >= 3) socket.destroy();
        });
        socket.once('close', () => {
          if (answer !== 'ok\n' && performance.now() < deadline) setTimeout(send, 150).unref();
        });
      };
      send();
    });
  },
};
