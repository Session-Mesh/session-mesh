// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The session-request store (session-requests.sqlite3) has one owner at a time: opening it turns every in-flight
// execution into execution_unknown, so server.py and mesh-web must never both open one configuration directory.
// Each takes the same flock on session-requests.sqlite3.lock before touching the database (sessionrequests.py,
// ocaml/front_lifecycle/session_request_db.ml). Here each side holds the store while the other starts: the second
// one exits non-zero with a message and leaves an `executing` row alone; once the holder is killed, the lock is
// gone with it and the next owner applies the restart barrier.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {REPO, removeScratch, runServer, type Scratch, scratchHome} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {accepts, sleep} from './web-front-lib.ts';

const PYTHON = process.env.MESH_PYTHON || 'python3';
const FRONT_ALL_WEB = nativeProbe('MESH_FRONT_ALL_WEB');
const REFUSED = /session-mesh: refusing to start: another process owns the session-request store \(lock .*session-requests\.sqlite3\.lock is held\)/;
const ID = 'eeeeeeeeeeeeeeeeeeeeeeee';

type Running = {child: ChildProcess; output: () => string; closed: Promise<void>};

function run(command: string, args: string[], env: NodeJS.ProcessEnv, cwd = REPO): Running {
  let output = '';
  const child = spawn(command, args, {cwd, env, stdio: ['pipe', 'pipe', 'pipe']});
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const closed = new Promise<void>(resolve => child.on('close', () => resolve()));
  return {child, output: () => output, closed};
}

async function until(label: string, ready: () => boolean | Promise<boolean>, running: Running): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (await ready()) return;
    if (running.child.exitCode !== null || running.child.signalCode !== null) break;
    await sleep(25);
  }
  assert.fail(`${label}:\n${running.output()}`);
}

async function kill(running: Running): Promise<void> {
  if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill('SIGKILL');
  await running.closed;
}

function prepare(where: Scratch): string {
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(where.confDir, 'token'), crypto.randomBytes(32).toString('hex') + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  return path.join(where.confDir, 'session-requests.sqlite3');
}

function startFront(where: Scratch): Running {
  return run(FRONT_ALL_WEB, [path.join(REPO, 'static')], where.env);
}

/** server.py's store alone, as server.py opens it at start, held until killed. */
function holdWithPython(where: Scratch, database: string): Running {
  const code = 'import sys, sessionrequests\nsessionrequests.Requests(sys.argv[1])\nprint("held", flush=True)\nsys.stdin.read()\n';
  return run(PYTHON, ['-c', code, database], where.env);
}

/** A live execution, as its owner records it before running the action. */
function executing(database: string): void {
  const db = new DatabaseSync(database);
  try {
    db.prepare("INSERT INTO session_requests (id, action, source_json, state, created_at) VALUES (?, 'restart', '{}', 'executing', 1e10)").run(ID);
  } finally {
    db.close();
  }
}

function state(database: string): unknown {
  const db = new DatabaseSync(database, {readOnly: true});
  try {
    return (db.prepare('SELECT state FROM session_requests WHERE id = ?').get(ID) as {state: string} | undefined)?.state;
  } finally {
    db.close();
  }
}

test('server.py refuses a store mesh-web owns, and opens it once mesh-web is gone', {timeout: 120_000}, async () => {
  const where = await scratchHome('store-owner-front-');
  const database = prepare(where);
  let front: Running | undefined;
  try {
    front = startFront(where);
    await until('front_all_web did not listen', async () => front!.output().includes('mesh-web on') && await accepts(where.port), front);
    executing(database);
    const second = await runServer(where);
    if (second.result.listened) second.child.kill('SIGKILL');
    assert.equal(second.result.listened, false, 'server.py started beside the front');
    // status 75 (EX_TEMPFAIL), apart from every other start failure: RestartPreventExitStatus=75 in the units
    assert.equal(second.result.code, 75);
    assert.match(second.result.output, REFUSED);
    assert.equal(state(database), 'executing', "the refused server.py left the front's execution alone");
    await kill(front);
    // the lock died with the front: the next owner starts and applies the restart barrier
    const holder = holdWithPython(where, database);
    try {
      await until('server.py could not take the store', () => holder.output().includes('held'), holder);
      assert.equal(state(database), 'execution_unknown');
    } finally {
      await kill(holder);
    }
  } finally {
    if (front) await kill(front);
    removeScratch(where.scratch);
  }
});

test('mesh-web refuses a store server.py owns, and opens it once server.py is gone', {timeout: 120_000}, async () => {
  const where = await scratchHome('store-owner-python-');
  const database = prepare(where);
  let holder: Running | undefined;
  let front: Running | undefined;
  try {
    holder = holdWithPython(where, database);
    await until('sessionrequests did not open the store', () => holder!.output().includes('held'), holder);
    executing(database);
    const refused = startFront(where);
    const timer = setTimeout(() => refused.child.kill('SIGKILL'), 60_000);
    await refused.closed;
    clearTimeout(timer);
    assert.equal(refused.child.exitCode, 75, `the front started beside server.py, or refused with another status:\n${refused.output()}`);
    assert.equal(refused.child.signalCode, null, `the front did not stop by itself:\n${refused.output()}`);
    assert.match(refused.output(), REFUSED);
    assert.equal(state(database), 'executing', "the refused front left server.py's execution alone");
    await kill(holder);
    front = startFront(where);
    await until('front_all_web did not listen once server.py was gone', async () => front!.output().includes('mesh-web on') && await accepts(where.port), front);
    assert.equal(state(database), 'execution_unknown');
  } finally {
    if (front) await kill(front);
    if (holder) await kill(holder);
    removeScratch(where.scratch);
  }
});
