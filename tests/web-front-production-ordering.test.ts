// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// When the production composition of the session-request store's owner (ocaml/web/lifecycle/front_composition.ml)
// runs in mesh-web's own body (front_production_web.exe; fixture: tests/web-front-production-lib.ts):
//
// - The store is the first thing the process takes. A second process on the same configuration directory, started on
//   the same port while a request is executing, prints one line and exits 1: no banner, no bound port, no file
//   written under the configuration directory, the executing request untouched.
// - Scheduling the approved requests is the last step before serving: a start that fails after the composition (an
//   unusable token) exits non-zero with the request still approved, and the next good start runs it once.
// - SIGTERM during an execution: the server cancels it and exits within a bound (as the session actions' stop always did);
//   nothing is launched after the signal, and the next start reports the request execution_unknown, never run again.
// - A store whose approved requests cannot be read fails the start: one line, exit status 1, nothing scheduled.
// - mesh-web itself (MESH_WEB_CMD) runs the same composition by default: it opens the store and its owner lock.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {REPO, removeScratch, scratchHome} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {agentsOf, alive, PROBE, production, REFUSED, REQUEST} from './web-front-production-lib.ts';
import {accepts, sleep} from './web-front-lib.ts';
import {HOST} from './web-front-sides-lib.ts';

type Run = {code: number | null; signal: string | null; output: string};

/** ``child`` to its end, killed (SIGKILL) after ``bound`` ms: its exit status and its whole output. */
function ended(child: ChildProcess, bound = 60_000): Promise<Run & {ms: number}> {
  const began = performance.now();
  let output = '';
  child.stdout?.on('data', chunk => { output += chunk; });
  child.stderr?.on('data', chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), bound);
  return new Promise(resolve => child.on('close', (code, signal) => {
    clearTimeout(timer);
    resolve({code, signal, output, ms: performance.now() - began});
  }));
}

/** The probe started on ``env``, run to its end (a start expected to fail). */
function runAlone(probe: string, env: NodeJS.ProcessEnv): Promise<Run> {
  return ended(spawn(nativeProbe(probe), [path.join(REPO, 'static')], {env, stdio: ['ignore', 'pipe', 'pipe']}));
}

/** A FIFO in place of the token file: each read of the server waits for a feed. */
class TokenPipe {
  reads = 0;
  private stopped = false;
  readonly file: string;
  constructor(file: string) { this.file = file; }

  /** One read served within a bound, then time for that reader to close the FIFO: a writer opening while it
   * still holds it would write a second token into the same read. Nonblocking opens cannot strand a worker
   * thread when a startup probe exits before reaching its next read. */
  async feed(text: string): Promise<void> {
    let fd: number | undefined;
    await waitFor('the token FIFO reader', 60_000, () => {
      if (this.stopped) return true;
      try { fd = fs.openSync(this.file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error; return false; }
    });
    if (fd === undefined) return;
    try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
    this.reads += 1;
    await sleep(300);
  }

  /** Every read served, until stop. */
  async feedWhile(text: () => string): Promise<void> {
    while (!this.stopped) await this.feed(text());
  }

  /** Ends feedWhile, including a feed still waiting for its reader. */
  async stop(feeding: Promise<void>): Promise<void> {
    this.stopped = true;
    try { await feeding; } finally { this.stopped = false; }
  }
}

/** ``dir`` itself and every entry under it: its path, kind, mode, size, modification time and content digest. */
function treeDigest(dir: string): string {
  const hash = crypto.createHash('sha256');
  const self = fs.lstatSync(dir, {bigint: true});
  hash.update(`.\0${self.mode}\0${self.mtimeNs}\0`);
  const walk = (at: string): void => {
    for (const name of fs.readdirSync(at).sort()) {
      const full = path.join(at, name);
      const st = fs.lstatSync(full, {bigint: true});
      hash.update(`${path.relative(dir, full)}\0${st.mode}\0${st.size}\0${st.mtimeNs}\0`);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) hash.update(fs.readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

test('the store first, the start last, and a bounded stop, in the production composition', {
  timeout: 900_000, skip: process.platform === 'linux' ? false : 'reads /proc'}, async () => {
  const {where, side, log, database, sids, launches, agentPid, askAndClaim, approve, approveOffline, settled, row,
    restartServer, send, cleanup} = await production('front-ordering-');
  const hups = (pid: number): boolean => {
    const file = `${log}.cx2.hup`;
    return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').includes(String(pid));
  };
  try {
    // a second owner, on the same port, while a request is executing: one line, nothing bound, nothing written
    const first = await askAndClaim('cx2', {action: 'restart'});
    const firstPid = agentPid('cx2');
    const firstDecided = approve(first.id, first.claim);
    await waitFor('the stop of cx2\'s agent begun', 60000, () => hups(firstPid));
    assert.equal(row(first.id).state, 'executing');
    const owner = side.child!;
    owner.kill('SIGSTOP');   // the owner keeps its lock and its port, and writes nothing meanwhile
    try {
      const quiet = treeDigest(where.confDir);
      await sleep(300);
      assert.equal(treeDigest(where.confDir), quiet, 'the configuration directory is quiet');
      const second = await runAlone(PROBE, where.env);
      assert.deepEqual([second.code, second.signal], [75, null], `the second owner exits 75 by itself:\n${second.output}`);
      assert.match(second.output.trim(), REFUSED, 'one line, and nothing else (no banner, no listening error)');
      assert.equal(treeDigest(where.confDir), quiet, 'nothing written under the configuration directory');
    } finally { owner.kill('SIGCONT'); }
    assert.equal(row(first.id).state === 'executing' || row(first.id).state === 'completed', true,
      `the request untouched by the refused process: ${row(first.id).state}`);
    await firstDecided;
    await waitFor('the first restart completed', 60000, () => row(first.id).state === 'completed');
    await settled('cx2', 2);
    assert.equal((await send('GET', `${REQUEST}?view=control`, 'cx1')).status, 200, 'the owner still answers');

    // SIGTERM while the PTY host stops the agent: the execution cancelled, the server gone within a bound, nothing
    // launched after, the request execution_unknown at the next start and never run again
    const term = await askAndClaim('cx2', {action: 'restart'});
    const termPid = agentPid('cx2');
    const termDecided = approve(term.id, term.claim);
    await waitFor('the stop of cx2\'s new agent begun', 60000, () => hups(termPid));
    const server = side.child!;
    const exit = ended(server, 60_000);
    server.kill('SIGTERM');
    const stopped = await exit;
    side.server = null;
    await termDecided;
    assert.deepEqual([stopped.code, stopped.signal], [0, null],
      `the server exits cleanly by itself after SIGTERM (not at the stop's deadline):\n${stopped.output}`);
    assert.ok(stopped.ms < 15_000, `within a bound: ${Math.round(stopped.ms)} ms`);
    assert.equal(row(term.id).state, 'executing', 'the cancelled execution never finished: its row stays durable');
    await waitFor('the stubborn agent stopped by the PTY host', 30000, () => !alive(termPid));
    await sleep(3000);
    assert.equal(launches('cx2').length, 2, 'nothing launched after SIGTERM');
    assert.match(side.output(), new RegExp(`^session actions: ${term.id} cancelled at shutdown$`, 'm'));
    await restartServer();
    assert.equal(row(term.id).state, 'execution_unknown');
    await sleep(3000);
    assert.equal(launches('cx2').length, 2, 'nothing launched at the next start');
    assert.deepEqual(agentsOf(sids.get('cx2')!), [], 'no agent on the stopped conversation');

    // a start that fails after the composition: the approved request stays approved, then runs once at the next good
    // start. The token is read by owners built before the composition and, last before serving, by the
    // authentication: served through a FIFO, each read waits for this test. A good start counts the reads up to its
    // first answer; the failing start gets one valid token fewer, then, after a pause in which nothing may begin, a
    // short one, which the authentication refuses.
    // These startup fixtures need a stopped server, not a crash: let its accepted connections close first.
    const tokenFile = path.join(where.confDir, 'token');
    const token = fs.readFileSync(tokenFile, 'utf8');
    await side.stopServer();
    fs.rmSync(tokenFile);
    assert.equal(spawnSync('mkfifo', ['-m', '600', tokenFile]).status, 0, 'mkfifo');
    const pipe = new TokenPipe(tokenFile);
    let reads: number;
    {
      const good = spawn(nativeProbe(PROBE), [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
      const run = ended(good, 120_000);
      const feeding = pipe.feedWhile(() => token);
      await waitFor('the good start answering', 60000, async () => {
        try { return (await side.send(Buffer.from(`GET / HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`, 'latin1'))).status > 0; }
        catch { return false; }
      });
      reads = pipe.reads;
      await pipe.stop(feeding);
      good.kill('SIGTERM');
      assert.equal((await run).signal, null, 'the good start stopped');
    }
    assert.ok(reads >= 2, `the token is read before and after the composition: ${reads} reads`);
    fs.rmSync(tokenFile);
    fs.writeFileSync(tokenFile, token, {mode: 0o600});
    await restartServer();
    const held = await askAndClaim('cx1', {action: 'restart'});
    await side.stopServer();
    approveOffline(held.id, held.claim);
    fs.rmSync(tokenFile);
    assert.equal(spawnSync('mkfifo', ['-m', '600', tokenFile]).status, 0, 'mkfifo');
    {
      const bad = spawn(nativeProbe(PROBE), [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
      const run = ended(bad, 120_000);
      for (let n = 1; n < reads; n += 1) await pipe.feed(token);
      await sleep(3000);
      assert.equal(row(held.id).state, 'approved', 'nothing began before the authentication read the token');
      await pipe.feed('short\n');
      const failed = await run;
      assert.notEqual(failed.code, 0, `the start fails:\n${failed.output}`);
      assert.match(failed.output, /mesh-web: .*token is too short/, failed.output);
    }
    assert.equal(row(held.id).state, 'approved', 'nothing began before the start failed');
    assert.equal(launches('cx1').length, 1, 'nothing launched');
    fs.rmSync(tokenFile);
    fs.writeFileSync(tokenFile, token, {mode: 0o600});
    await restartServer();
    await settled('cx1', 2);
    await waitFor('the held restart completed', 30000, () => row(held.id).state === 'completed');
    await side.stopServer();
    await restartServer();
    await sleep(3000);
    assert.equal(launches('cx1').length, 2, 'run exactly once');

    // SIGTERM while the start reads the store (its write lock held by this test, so the start waits on it, up to the
    // store's 5 s busy timeout): the signal is kept and the server stops by itself once the start returns, instead of
    // serving until it is killed. The token FIFO tells when the start is near: the first read comes after the store
    // is open, the last one is the authentication's, right before the start.
    await side.stopServer();
    fs.rmSync(tokenFile);
    assert.equal(spawnSync('mkfifo', ['-m', '600', tokenFile]).status, 0, 'mkfifo');
    {
      const slow = spawn(nativeProbe(PROBE), [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
      const run = ended(slow, 30_000);
      await pipe.feed(token);
      const lock = new DatabaseSync(database);
      lock.exec('BEGIN IMMEDIATE');
      try {
        for (let n = 1; n < reads; n += 1) await pipe.feed(token);
        await sleep(500);
        slow.kill('SIGTERM');
        await sleep(500);
      } finally {
        lock.exec('COMMIT');
        lock.close();
      }
      const stopped = await run;
      assert.deepEqual([stopped.code, stopped.signal], [0, null],
        `a SIGTERM received during the start stops the server by itself:\n${stopped.output}`);
    }
    fs.rmSync(tokenFile);
    fs.writeFileSync(tokenFile, token, {mode: 0o600});
    await restartServer();

    // the approved requests unreadable at the start: the start fails, one line, exit status 1
    const unreadable = await askAndClaim('cx1', {action: 'restart'});
    await side.stopServer();
    approveOffline(unreadable.id, unreadable.claim);
    {
      const db = new DatabaseSync(database);
      try { db.prepare('UPDATE session_requests SET source_json = ? WHERE id = ?').run('not json', unreadable.id); }
      finally { db.close(); }
    }
    const refused = await runAlone(PROBE, where.env);
    assert.deepEqual([refused.code, refused.signal], [1, null], `the start fails:\n${refused.output}`);
    const lines = refused.output.trim().split('\n');
    assert.match(lines[lines.length - 1]!, /^session-mesh: refusing to start: session actions: approved requests unreadable: /,
      refused.output);
    assert.doesNotMatch(refused.output, /session requests unusable/, 'the store opened: the start failed');
    assert.equal(row(unreadable.id).state, 'approved');
    assert.equal(launches('cx1').length, 2, 'nothing launched');
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- server output ---\n${side.output()}`, {cause: error});
  } finally {
    await cleanup();
  }
});

test('mesh-web owns the session-request store by default', async () => {
  const where = await scratchHome('front-ordering-off-');
  try {
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), crypto.randomBytes(32).toString('hex') + '\n', {mode: 0o600});
    const child = spawn(nativeProbe('MESH_WEB_CMD'), [path.join(REPO, 'static')], {env: where.env, stdio: ['ignore', 'pipe', 'pipe']});
    const exit = ended(child, 60_000);
    let listening = false;
    for (let attempt = 0; attempt < 400 && child.exitCode === null && !listening; attempt += 1) {
      listening = await accepts(where.port);
      if (!listening) await sleep(25);
    }
    child.kill('SIGTERM');
    const run = await exit;
    assert.ok(listening, `mesh-web listens on MESH_PORT:\n${run.output}`);
    assert.match(run.output, new RegExp(`^mesh-web on http://127\\.0\\.0\\.1:${where.port},`, 'm'));
    const store = fs.readdirSync(where.confDir);
    assert.ok(store.includes('session-requests.sqlite3') && store.includes('session-requests.sqlite3.lock'),
      `the request database and its owner lock: ${store.join(' ')}`);
  } finally {
    removeScratch(where.scratch);
  }
});
