// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// scripts/preprod.sh start|status|stop with mesh-web and the native PTY host, on scratch paths under a fake
// HOME holding a sentinel live configuration, cache and runtime directory:
// - start without a mesh-web fails before creating anything;
// - start creates a private master token, prints the URL, and serves the sign-in and sessions routes;
// - sessions made there survive a PTY host crash as restorable entries, and come back;
// - stop ends the processes named by the pid files and status says stopped (3);
// - the live state comes out byte for byte and mtime for mtime unchanged.
// The safety check itself is covered by tests/preprod-runtime-dir.test.ts.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {freePort} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {ptyhostArgv} from './ptyhost-command.ts';

const LAUNCHER = path.resolve(import.meta.dirname, '..', 'scripts', 'preprod.sh');
const scratches: string[] = [];
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

type World = {root: string; home: string; live: string; cache: string; liveRuntime: string; pre: string; work: string;
  port: number; env: NodeJS.ProcessEnv};

async function world(): Promise<World> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pp-')));
  scratches.push(root);
  const home = path.join(root, 'home');
  const live = path.join(home, '.config', 'session-mesh');
  const cache = path.join(home, '.cache', 'session-mesh');
  const liveRuntime = path.join(root, 'livert');
  fs.mkdirSync(live, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(live, 'token'), 'LIVE-TOKEN\n', {mode: 0o600});
  fs.mkdirSync(cache, {recursive: true});
  fs.writeFileSync(path.join(cache, 'history.json'), '{}');
  fs.mkdirSync(liveRuntime, {mode: 0o700});
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const port = await freePort();
  const pre = path.join(root, 'pre');
  const env: NodeJS.ProcessEnv = {PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', SHELL: '/bin/sh',
    XDG_RUNTIME_DIR: liveRuntime, MESH_PREPROD_PORT: String(port), MESH_PREPROD_DIR: pre,
    MESH_PREPROD_RUNTIME: path.join(root, 'prert'), MESH_WEB_CMD: nativeProbe('MESH_WEB_CMD'),
    MESH_PTYHOST_CMD: ptyhostArgv()[0]};
  if (process.env.MESH_MESH_HISTORY_CMD) env.MESH_MESH_HISTORY_CMD = process.env.MESH_MESH_HISTORY_CMD;
  return {root, home, live, cache, liveRuntime, pre, work, port, env};
}

const run = (where: World, command: string, extra: NodeJS.ProcessEnv = {}) =>
  spawnSync('/bin/bash', [LAUNCHER, command], {env: {...where.env, ...extra}, encoding: 'utf8', timeout: 60000});

/** {relative path: [mtime, bytes]} for everything under `root`, `root` itself included. */
function treeState(root: string): Record<string, [number, string | null]> {
  const state: Record<string, [number, string | null]> = {'.': [fs.statSync(root).mtimeMs, null]};
  for (const entry of fs.readdirSync(root, {recursive: true}) as string[]) {
    const full = path.join(root, entry);
    const stat = fs.lstatSync(full);
    state[entry] = [stat.mtimeMs, stat.isFile() ? fs.readFileSync(full, 'base64') : null];
  }
  return state;
}

const alive = (pid: number): boolean => fs.existsSync(`/proc/${pid}`) && !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));

/** The direct children of `parent`, from /proc. */
function childrenOf(parent: number): number[] {
  const found: number[] = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (ppid === parent) found.push(Number(entry));
    } catch { /* gone */ }
  }
  return found;
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeout: number, what: string): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

after(() => { for (const dir of scratches) fs.rmSync(dir, {recursive: true, force: true}); });

test('start without a mesh-web fails before creating anything', async () => {
  const where = await world();
  const empty = path.join(where.root, 'nobin');
  fs.mkdirSync(empty);
  const result = run(where, 'start', {MESH_WEB_CMD: '', PATH: `${empty}:/usr/bin:/bin`});
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /no mesh-web/);
  assert.ok(!fs.existsSync(where.pre));
});

test('a pre-production mesh creates, restores and closes sessions, and the live one sees nothing', {timeout: 180_000}, async () => {
  const where = await world();
  const before = Object.fromEntries([where.live, where.cache, where.liveRuntime].map(d => [d, treeState(d)]));
  try {
    const started = run(where, 'start');
    assert.equal(started.status, 0, started.stderr);
    const tokenFile = path.join(where.pre, 'conf', 'token');
    assert.ok(started.stdout.includes(`http://127.0.0.1:${where.port}/`), started.stdout);
    assert.ok(started.stdout.includes(tokenFile), started.stdout);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(where.pre, 'conf')).mode & 0o777, 0o700);
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.match(token, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(run(where, 'status').status, 0);

    const base = `http://127.0.0.1:${where.port}`;
    const login = await fetch(`${base}/login?token=${token}`, {redirect: 'manual'});
    assert.equal(login.status, 302);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.match(cookie, /^mesh_auth=./);
    const call = async (method: string, route: string, body?: unknown): Promise<{status: number; data: any}> => {
      const response = await fetch(base + route, {method, headers: {Cookie: cookie, 'Content-Type': 'application/json'},
        body: body === undefined ? undefined : JSON.stringify(body)});
      const text = await response.text();
      let data: unknown = text;
      try { data = JSON.parse(text); } catch { /* text */ }
      return {status: response.status, data};
    };
    const sessions = async (): Promise<{mesh: {name: string; created: number}[]; restorable: {name: string}[]}> =>
      (await call('GET', '/api/sessions')).data;
    const kill = async (name: string): Promise<number> => {
      const created = (await sessions()).mesh.find(s => s.name === name)!.created;
      return (await call('POST', `/api/kill/${name}`, {created})).status;
    };

    for (const name of ['shell1', 'shell2', 'doomed']) {
      const made = await call('POST', '/api/new', {preset: 'shell', cwd: where.work, name});
      assert.equal(made.status, 200, JSON.stringify(made.data));
    }
    await waitFor(async () => {
      const names = (await sessions()).mesh.map(s => s.name);
      return ['shell1', 'shell2', 'doomed'].every(n => names.includes(n)) ? true : undefined;
    }, 20000, 'the three sessions');
    assert.equal(await kill('doomed'), 200);
    await waitFor(async () => fs.existsSync(path.join(where.pre, 'conf', 'sessions-snapshot.json')) ? true : undefined,
      20000, 'the sessions snapshot');

    // the PTY host dies with its sessions, then comes back: the sessions are offered for restore
    const hostPid = Number(fs.readFileSync(path.join(where.pre, 'ptyhost.pid'), 'utf8'));
    const shells = childrenOf(hostPid);
    process.kill(hostPid, 'SIGKILL');
    for (const shell of shells) { try { process.kill(-shell, 'SIGKILL'); } catch { /* already gone */ } }
    await waitFor(async () => alive(hostPid) ? undefined : true, 10000, 'the PTY host to end');
    // SIGKILL leaves a socket inode while mesh-web keeps its port open.
    // Hold the replacement before exec to expose any premature readiness.
    const delayed = path.join(where.root, 'delayed-host');
    const marker = path.join(where.root, 'starting');
    fs.writeFileSync(delayed, '#!/bin/sh\nsleep 0.4\n: > "$STARTING"\nexec "$REAL_HOST"\n', {mode: 0o700});
    const restarted = run(where, 'start', {MESH_PTYHOST_CMD: delayed, STARTING: marker,
      REAL_HOST: where.env.MESH_PTYHOST_CMD});
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.ok(fs.existsSync(marker), 'start returned before the replacement PTY host started');
    const restorable = await waitFor(async () => {
      const names = (await sessions()).restorable.map(e => e.name).sort();
      return names.length ? names : undefined;
    }, 20000, 'restorable sessions');
    assert.deepEqual(restorable, ['shell1', 'shell2']);
    const restored = await call('POST', '/api/restore', {names: ['shell1', 'shell2']});
    assert.equal(restored.status, 200, JSON.stringify(restored.data));
    assert.ok(Object.values(restored.data.results as Record<string, {ok: boolean}>).every(r => r.ok), JSON.stringify(restored.data));
    await waitFor(async () => {
      const names = (await sessions()).mesh.map(s => s.name);
      return names.includes('shell1') && names.includes('shell2') ? true : undefined;
    }, 20000, 'the restored sessions');

    // push is off: nothing can subscribe, so the store stays empty
    const key = await call('GET', '/api/push/key');
    assert.equal(key.data.available, false, JSON.stringify(key.data));
    assert.ok(!fs.existsSync(path.join(where.pre, 'conf', 'push.json')));

    for (const name of ['shell1', 'shell2']) assert.equal(await kill(name), 200);

    const pids = ['server', 'ptyhost'].map(name => Number(fs.readFileSync(path.join(where.pre, `${name}.pid`), 'utf8')));
    assert.ok(pids.every(alive));
    const stopped = run(where, 'stop');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(run(where, 'status').status, 3);
    assert.ok(!pids.some(alive), 'the processes the pid files named are gone');
    assert.deepEqual(fs.readdirSync(where.pre).filter(name => name.endsWith('.pid')), []);
    assert.ok(fs.readdirSync(path.join(where.pre, 'conf')).includes('sessions-snapshot.json'));

    assert.deepEqual(Object.fromEntries([where.live, where.cache, where.liveRuntime].map(d => [d, treeState(d)])), before);
  } finally {
    run(where, 'stop');
  }
});
