// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {installFakeClaude, MANAGED} from './claude-wake-lib.ts';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {startProxy, type Proxy} from './ptyhost-proxy-lib.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';
import {HISTORY, Side} from './web-front-sides-lib.ts';

type Session = {id: string; agent?: {session_id?: string} | null};
type Listed = {name: string; created: number; pty_capabilities: string[]; meta: {nonce?: string}};
type Launch = {pid: number; sid: string; argv: string[]};

test('native restart through a legacy PTY replaces Claude with a fresh wake socket', {
  timeout: 90_000, skip: MANAGED.length > 0 && 'managed Claude settings affect socket delivery',
}, async () => {
  const {bin, PATH, MESH_BIN_DIR} = installFakeClaude();
  let front: Side | undefined;
  let realHost: Side | undefined;
  let proxy: Proxy | undefined;
  try {
    const sid = crypto.randomUUID();
    // Let the same Claude fixture report the conversation the native front discovers.
    fs.appendFileSync(path.join(bin, 'fake-claude.js'), [
      "const path = require('node:path');",
      "const resume = args.indexOf('--resume');",
      `const sid = resume >= 0 ? args[resume + 1] : ${JSON.stringify(sid)};`,
      "const sessions = path.join(process.env.HOME, '.claude', 'sessions');",
      'fs.mkdirSync(sessions, {recursive: true});',
      "fs.writeFileSync(path.join(sessions, process.pid + '.json'), JSON.stringify({sessionId: sid, status: 'idle'}));",
      "fs.appendFileSync('./launches.jsonl', JSON.stringify({pid: process.pid, sid, argv: args}) + '\\n');",
      '',
    ].join('\n'));

    const where = await scratchHome('replace-cw-', {PATH, MESH_BIN_DIR, MESH_MESH_HISTORY_CMD: HISTORY,
      CLAUDE_CONFIG_DIR: undefined});
    const side = new Side('front', where);
    front = side;
    const name = 'replace-claude';
    const cwd = path.join(where.home, name);
    const localBin = path.join(where.home, '.local', 'bin');
    const transcriptDir = path.join(where.home, '.claude', 'projects', name);
    fs.mkdirSync(localBin, {recursive: true});
    fs.symlinkSync(path.join(bin, 'claude'), path.join(localBin, 'claude'));
    fs.writeFileSync(path.join(where.home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n', {mode: 0o600});
    fs.mkdirSync(cwd);
    fs.mkdirSync(transcriptDir, {recursive: true});
    fs.writeFileSync(path.join(transcriptDir, `${sid}.jsonl`), `${JSON.stringify({type: 'user', sessionId: sid, cwd})}\n`);

    side.token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${side.token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    const settings = path.join(where.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [where.home], enabled_agents: ['claude']}));
    where.env.MESH_LAUNCH_SETTINGS = settings;

    const originalRuntime = path.join(where.home, 'pty-runtime');
    fs.mkdirSync(originalRuntime, {mode: 0o700});
    const host = new Side('real PTY', {...where, env: {...where.env, XDG_RUNTIME_DIR: originalRuntime}});
    realHost = host;
    await host.startHost();
    const operations: string[] = [];
    proxy = await startProxy(side.socket, host.socket, (operation: {op: string}) => {
      operations.push(operation.op);
      if (operation.op !== 'list') return;
      const listing = request(host.socket, operation) as Promise<Listed[]>;
      return {replyAfter: listing.then(items => items.map(item => ({...item,
        pty_capabilities: item.pty_capabilities.filter(cap => cap !== 'agent_relaunch_v1'),
      })))};
    });
    await side.startServer();

    const origin = `http://127.0.0.1:${where.port}`;
    const post = (target: string, value: Record<string, unknown>, credentials: Record<string, string>) =>
      fetch(`${origin}${target}`, {method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json', ...credentials},
        body: JSON.stringify(value)});
    const bearer = {Authorization: `Bearer ${side.token}`};
    const launched = await post('/api/new', {name, cwd, preset: 'claude'}, bearer);
    assert.equal(launched.status, 200, await launched.text());

    const trace = path.join(cwd, 'launches.jsonl');
    const readLaunch = async (index: number): Promise<Launch> => {
      let line = '';
      await waitFor(`Claude records launch ${index + 1}`, 10_000, () => {
        if (fs.existsSync(trace)) line = fs.readFileSync(trace, 'utf8').split('\n').slice(0, -1)[index] ?? '';
        return line !== '';
      });
      return JSON.parse(line) as Launch;
    };
    const conversation = async (id: string) => {
      const response = await fetch(`${origin}/api/sessions`, {headers: bearer});
      assert.equal(response.status, 200);
      const {mesh} = await response.json() as {mesh: Session[]};
      return mesh.find(item => item.id === id)?.agent?.session_id;
    };
    const hostEntries = () => request(host.socket, {op: 'list'}) as Promise<Listed[]>;
    const flag = '--messaging-socket-path';
    const socketArgument = (launch: Launch, entry: Listed) => {
      assert.match(entry.meta.nonce ?? '', /^[0-9a-f]{32}$/);
      const hash = crypto.createHash('sha256').update('session-mesh/claude-wake\0' + entry.meta.nonce).digest('hex').slice(0, 20);
      const socket = path.join(path.dirname(side.socket), 'claude-wake', `${hash}.sock`);
      assert.equal(launch.argv.filter(word => word === flag || word.startsWith(`${flag}=`)).length, 1);
      assert.equal(launch.argv[launch.argv.indexOf(flag) + 1], socket);
      return socket;
    };

    const first = await readLaunch(0);
    await waitFor('the native front discovers the first conversation', 10_000, async () => await conversation(name) === sid);
    const original = (await hostEntries()).find(entry => entry.name === name);
    assert.ok(original?.pty_capabilities.includes('agent_relaunch_v1'));
    const firstSocket = socketArgument(first, original);
    await waitFor('the original Claude binds its wake socket', 5_000, () => fs.existsSync(firstSocket));

    const login = await fetch(`${origin}/login`, {method: 'POST', redirect: 'manual',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({token: side.token})});
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const token = fs.readFileSync(path.join(cwd, 'token'), 'utf8');
    const made = await post('/api/session-actions/@self/request', {action: 'restart'}, {Authorization: `MeshSession ${token}`});
    assert.equal(made.status, 202, await made.clone().text());
    const {request: action} = await made.json() as {request: {id: string}};
    const claimed = await post(`/api/session-actions/${action.id}/claim`, {tab_nonce: 'd'.repeat(32)}, {Cookie: cookie});
    assert.equal(claimed.status, 200, await claimed.clone().text());
    const {claim_nonce} = await claimed.json() as {claim_nonce: string};

    const since = operations.length;
    const decision = await post(`/api/session-actions/${action.id}/decision`, {approve: true, claim_nonce}, {Cookie: cookie});
    assert.equal(decision.status, 200, await decision.clone().text());
    const {request: approved} = await decision.json() as {request: {state: string; result?: {id?: string}}};
    assert.equal(approved.state, 'completed', JSON.stringify(approved));
    const replacement = approved.result?.id;
    assert.ok(replacement && replacement !== name, 'the legacy path creates a replacement terminal');
    const ops = operations.slice(since);
    assert.ok(ops.includes('kill_if') && ops.indexOf('kill_if') < ops.indexOf('start_if'));
    assert.ok(!ops.includes('stop_agent_if'));

    const second = await readLaunch(1);
    const entries = await hostEntries();
    const replaced = entries.find(entry => entry.name === replacement);
    assert.ok(replaced && replaced.created > original.created);
    assert.ok(!entries.some(entry => entry.name === name));
    assert.notEqual(replaced.meta.nonce, original.meta.nonce);
    assert.notEqual(second.pid, first.pid);
    assert.equal(second.sid, sid);
    assert.ok(second.argv.includes('--resume'));
    assert.equal(second.argv[second.argv.indexOf('--resume') + 1], sid);
    const secondSocket = socketArgument(second, replaced);
    assert.notEqual(secondSocket, firstSocket);
    await waitFor('the replacement Claude binds its wake socket', 5_000, () => fs.existsSync(secondSocket));
    assert.ok(fs.lstatSync(secondSocket).isSocket());
    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection(secondSocket, () => client.end('replacement wake\n', resolve));
      client.once('error', reject);
    });
    const received = path.join(cwd, 'socket.log');
    await waitFor('the replacement Claude receives the line on its wake socket', 5_000,
      () => fs.existsSync(received) && fs.readFileSync(received, 'utf8') === 'replacement wake\n');
    await waitFor('the native front lists the replacement with the same conversation', 10_000,
      async () => await conversation(replacement) === sid);
  } finally {
    await front?.stopServer().catch(() => undefined);
    proxy?.close();
    await realHost?.stopHost().catch(() => undefined);
    await realHost?.endSessions();
    if (front) removeScratch(front.where.scratch);
    removeScratch(bin);
  }
});
