// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {isBindCollision, retryBindCollision, SideStartupError} from './helpers/bind-retry.ts';
import {AgentMesh} from './helpers/agent-mail-mesh.ts';
import {listensLoopbackFrom} from './helpers/listener-owner.ts';
import {duringLabStartup} from './helpers/local-clients-lab.ts';
import {listenerReady, runServer, scratchHome, startMesh, startupState, type Scratch} from './mesh-server-lib.ts';

test('partial Local clients startup waits for host close before removing scratch and preserves the failure', async () => {
  for (const {stage, rejected, expected} of [
    {stage: 'setup', rejected: null, expected: []},
    {stage: 'front', rejected: null, expected: ['SIGTERM', 'close']},
    {stage: 'extension', rejected: null, expected: ['front', 'SIGTERM', 'close']},
    {stage: 'extension', rejected: 'front', expected: ['front', 'SIGTERM', 'close']},
    {stage: 'extension', rejected: 'host', expected: ['front', 'SIGTERM']},
  ]) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-local-clients-'));
    const events: string[] = [];
    const failure = new Error(stage);
    try {
      await assert.rejects(duringLabStartup(scratch, async resources => {
        if (stage === 'setup') throw failure;
        const host = Object.assign(new EventEmitter(), {
          pid: 123, exitCode: null, signalCode: null,
          kill(signal: string) {
            events.push(signal);
            if (rejected === 'host') throw new Error('host stop failed');
            setImmediate(() => {
              events.push(fs.existsSync(scratch) ? 'close' : 'removed too soon');
              host.emit('close');
            });
          },
        });
        resources.host = host as unknown as ChildProcess;
        if (stage === 'extension') resources.front = {async stop() {
          events.push('front');
          if (rejected === 'front') throw new Error('front stop failed');
        }};
        throw failure;
      }), error => error === failure);
      assert.deepEqual(events, expected);
      assert.equal(fs.existsSync(scratch), rejected !== null);
    } finally { fs.rmSync(scratch, {recursive: true, force: true}); }
  }
});

/** mesh-web's output for a bind on a port another listener holds: Eio's io_uring backend (Linux), or its POSIX one
 * (macOS, EIO_BACKEND=posix). */
const collision = (backend: 'io_uring' | 'posix') => backend === 'io_uring'
  ? 'Fatal error: exception Eio.Io Unix_error (Address already in use, "bind", "")'
  : 'Fatal error: exception Unix.Unix_error(Unix.EADDRINUSE, "bind", "")';

/** Model a child that has already exited: no server or socket is started by these tests. */
function fixture(outcomes: Array<string | null>) {
  const scratches: string[] = [];
  const ports: number[] = [];
  const owners: Array<typeof listensLoopbackFrom | undefined> = [];
  const create: typeof scratchHome = async (_prefix, env = {}) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-bind-retry-'));
    scratches.push(scratch);
    const port = 41000 + scratches.length;
    ports.push(port);
    const home = path.join(scratch, 'home');
    fs.mkdirSync(home);
    return {scratch, home, confDir: path.join(home, 'config'), port,
      env: {MESH_PORT: String(port), ...env}};
  };
  const run: typeof runServer = async (_where: Scratch, _source?: string, owns?: typeof listensLoopbackFrom) => {
    owners.push(owns);
    const result = outcomes.shift();
    assert.notEqual(result, undefined, 'unexpected extra attempt');
    const output = result ?? '';
    const child = {exitCode: 0, signalCode: null} as unknown as ChildProcess;
    return {child, result: {code: result === null ? null : 1, output, listened: result === null}, output: () => output};
  };
  return {scratches, ports, owners, dependencies: {scratchHome: create, runServer: run}};
}

test('strict loopback ownership is opt-in and forwarded to the server check', async () => {
  const normal = fixture([null]);
  const first = await startMesh('normal-', {}, undefined, normal.dependencies);
  await first.stop();
  assert.deepEqual(normal.owners, [undefined]);
  const strict = fixture([null]);
  const second = await startMesh('strict-', {}, undefined, {...strict.dependencies, owns: listensLoopbackFrom});
  await second.stop();
  assert.deepEqual(strict.owners, [listensLoopbackFrom]);
});

test('the connection is not probed when the expected listener is not owned', async () => {
  const child = {pid: 42, exitCode: null, signalCode: null};
  let probes = 0;
  assert.equal(await listenerReady(child, 4567, () => false, async () => { probes++; return true; }), false);
  assert.equal(probes, 0);
});

test('listener ownership must still hold after the connection probe', async () => {
  const child = {pid: 42, exitCode: null, signalCode: null};
  let checks = 0;
  assert.equal(await listenerReady(child, 4567, () => ++checks === 1, async () => true), false);
  assert.equal(checks, 2);
});

test('only mesh-web bind collisions match', () => {
  assert.equal(isBindCollision(collision('io_uring')), true);
  assert.equal(isBindCollision(collision('posix')), true);
  assert.equal(isBindCollision('address already in use'), false);
  assert.equal(isBindCollision('OSError: [Errno 98] error while attempting to bind on address: address already in use'), false);
  assert.equal(isBindCollision('Fatal error: exception Eio.Io Unix_error (Permission denied, "bind", "")'), false);
  assert.equal(isBindCollision('Fatal error: exception Unix.Unix_error(Unix.EACCES, "bind", "")'), false);
  assert.equal(isBindCollision('Fatal error: exception Unix.Unix_error(Unix.EADDRINUSE, "connect", "")'), false);
});

test('Side startup reports a bounded category and never includes child output', () => {
  for (const [output, cause] of [
    ['', 'no_output'],
    ['mesh-web: MESH_PORT must be a port number (private marker)', 'invalid_configuration'],
    ['mesh-web: cannot create the token: private marker', 'token_creation_failed'],
    ['session-mesh: refusing to start: another process owns the session-request store, private marker', 'store_busy'],
    [collision('posix') + ' private marker', 'bind_collision'],
    ['private marker', 'unrecognized_output'],
  ] as const) {
    const error = new SideStartupError('MESH_WEB_CMD', 'running, 10101ms, probes=400', 'startup banner', output);
    assert.equal(error.message,
      `MESH_WEB_CMD did not listen:\nrunning, 10101ms, probes=400, waiting for startup banner, cause=${cause}`);
    assert.equal(error.bindCollision, cause === 'bind_collision');
  }
});

test('agent mail starts a fresh server on bind collision and stops before launching agents on other errors', async () => {
  const f = fixture([collision('io_uring'), 'startup failed']);
  const bins = new Set<string>();
  const create: typeof scratchHome = async (prefix, env) => {
    bins.add(path.dirname(env!.SHELL!));
    return f.dependencies.scratchHome(prefix, env);
  };
  await assert.rejects(AgentMesh.start('flow-', ['alpha'], {...f.dependencies, scratchHome: create}), /startup failed/);
  assert.equal(bins.size, 1);
  assert.equal(f.scratches.length, 2);
  assert.notEqual(f.ports[0], f.ports[1]);
  for (const dir of [...bins, ...f.scratches]) assert.equal(fs.existsSync(dir), false);
});

test('a collision retries with a fresh scratch and cleans both attempts', async () => {
  const f = fixture([collision('io_uring'), null]);
  const mesh = await retryBindCollision(() => startMesh('work-doc-route-', {}, undefined, f.dependencies));
  try {
    assert.equal(f.scratches.length, 2);
    assert.notEqual(f.ports[0], f.ports[1]);
    assert.equal(fs.existsSync(f.scratches[0]!), false);
    assert.equal(fs.existsSync(f.scratches[1]!), true);
  } finally { await mesh.stop(); }
  assert.equal(fs.existsSync(f.scratches[1]!), false);
});

test('a different failure is propagated without retry and its scratch is removed', async () => {
  const f = fixture(['invalid configuration']);
  await assert.rejects(retryBindCollision(() => startMesh('work-doc-route-', {}, undefined, f.dependencies)),
    /invalid configuration/);
  assert.equal(f.scratches.length, 1);
  assert.equal(fs.existsSync(f.scratches[0]!), false);
});

test('a fifth collision is propagated and every failed scratch is removed', async () => {
  const f = fixture(Array.from({length: 5}, () => collision('posix')));
  await assert.rejects(retryBindCollision(() => startMesh('work-doc-route-', {}, undefined, f.dependencies)),
    /Address already in use|EADDRINUSE/);
  assert.equal(f.scratches.length, 5);
  for (const scratch of f.scratches) assert.equal(fs.existsSync(scratch), false);
});

test('the final bind error is not replaced with a generic failure', async () => {
  let attempts = 0;
  const last = new Error(`mesh-web did not listen:\n${collision('io_uring')}`);
  await assert.rejects(retryBindCollision(async () => {
    attempts++;
    if (attempts === 5) throw last;
    throw new Error(`mesh-web did not listen:\n${collision('io_uring')}`);
  }), error => error === last);
  assert.equal(attempts, 5);
});

test('normal startMesh still calls prepare once and never retries an explicit port', async () => {
  const f = fixture([collision('io_uring')]);
  let prepares = 0;
  await assert.rejects(startMesh('explicit-', {MESH_PORT: '4567'}, where => {
    prepares++;
    assert.equal(where.env.MESH_PORT, '4567');
  }, f.dependencies), /Address already in use/);
  assert.equal(prepares, 1);
  assert.equal(f.scratches.length, 1);
  assert.equal(fs.existsSync(f.scratches[0]!), false);
});

test('startFront reports a bounded cause without exposing child output', async () => {
  const {startFront} = await import('./web-front-lib.ts');
  for (const [line, cause] of [
    ['mesh-web: MESH_PORT must be a port number', 'invalid_configuration'],
    ['mesh-web: cannot create the token:', 'token_creation_failed'],
    ['session-mesh: refusing to start: another process owns the session-request store', 'store_busy'],
    [collision('posix'), 'bind_collision'],
    ['unrecognized error', 'unknown'],
  ] as const) {
    const wrap = [process.execPath, '-e', 'console.error(process.env.FIXTURE_ERROR); process.exitCode = 2'];
    await assert.rejects(startFront({FIXTURE_ERROR: line + ' private-marker'}, 0, '127.0.0.1', wrap), (error: Error) => {
      assert.match(error.message, /^mesh-web did not listen:\nexit 2, \d+ms, probes=\d+, waiting for startup banner, bindCollision=(true|false), cause=[a-z_]+$/);
      assert.ok(error.message.endsWith(`bindCollision=${cause === 'bind_collision'}, cause=${cause}`));
      assert.ok(!error.message.includes('private-marker'));
      return true;
    });
  }
});

test('startup diagnostics distinguish signal, exit and running before cleanup', () => {
  assert.equal(startupState({exitCode: null, signalCode: 'SIGTERM'}, 12.6, 1), 'SIGTERM, 13ms, probes=1');
  assert.equal(startupState({exitCode: 0, signalCode: null}, 15, 0), 'exit 0, 15ms, probes=0');
  assert.equal(startupState({exitCode: null, signalCode: null}, 19, 2), 'running, 19ms, probes=2');
});

test('silent startup reports the pre-cleanup state without triggering a bind retry', async () => {
  const f = fixture(['']);
  const startup = 'running, 20011ms, probes=400, owned=true, connected=false';
  const run: typeof runServer = async (...args) => {
    const server = await f.dependencies.runServer(...args);
    server.result.startup = startup;
    return server;
  };
  await assert.rejects(retryBindCollision(() => startMesh('silent-', {}, undefined,
    {...f.dependencies, runServer: run})), {message: 'mesh-web did not listen:\n' + startup});
  assert.equal(f.scratches.length, 1);
  assert.equal(fs.existsSync(f.scratches[0]!), false);
});
