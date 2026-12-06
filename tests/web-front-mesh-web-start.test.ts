// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// mesh-web itself (MESH_WEB_CMD, the production composition) on a scratch configuration directory and a PTY host
// double that counts its `list` requests:
//
// - A second mesh-web on the same configuration directory is refused with one line, exit status 75, while the
//   first keeps the store's owner lock.
// - mesh-web without its agent hook table beside the static root stops with one line, not an exception.
// - The push notifier on the default composition: with a subscription, at most one native listing round (counted in
//   the PTY host's `list` requests, against those of one GET /api/sessions) per tick of five seconds; none without.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, scratchHome, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {REFUSED} from './web-front-production-lib.ts';
import {exchange, fakePtyHost, parseResponse, sleep, startFront} from './web-front-lib.ts';
import {HOST} from './web-front-sides-lib.ts';

/** A process run to its end (a start expected to be refused): exit status and output. */
function ended(command: string, args: string[], env: NodeJS.ProcessEnv, bound = 60_000):
  Promise<{code: number | null; signal: string | null; output: string}> {
  const child = spawn(command, args, {cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe']});
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk; });
  child.stderr!.on('data', chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), bound);
  return new Promise(resolve => child.on('close', (code, signal) => { clearTimeout(timer); resolve({code, signal, output}); }));
}

async function bare(prefix: string): Promise<{where: Scratch; host: net.Server; lists: () => number}> {
  const where = await scratchHome(prefix);
  fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(where.confDir, 'token'), crypto.randomBytes(32).toString('hex') + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
  let count = 0;
  const host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => { count += 1; return []; });
  return {where, host, lists: () => count};
}

test('a second mesh-web on the same directory, and one without its hook table, stop with one line', {timeout: 300_000}, async () => {
  const {where, host} = await bare('web-start-');
  const meshWeb = nativeProbe('MESH_WEB_CMD');
  try {
    // the store's owner lock is held by the first: the second prints one line and exits 75
    const front = await startFront(where.env, where.port);
    try {
      const refused = await ended(meshWeb, [path.join(REPO, 'static')], where.env);
      assert.deepEqual([refused.code, refused.signal], [75, null], refused.output);
      assert.match(refused.output.trim(), REFUSED, `one line:\n${refused.output}`);
    } finally { await front.stop(); }

    // an installation without its agent hook table (read beside the static root): one line, exit status 2
    const install = path.join(where.scratch, 'install');
    fs.mkdirSync(path.join(install, 'static'), {recursive: true});
    const missing = await ended(meshWeb, [path.join(install, 'static')], where.env);
    assert.deepEqual([missing.code, missing.signal], [2, null], missing.output);
    assert.match(missing.output, /^mesh-web: agent-hooks\.json cannot be read: .*No such file or directory$/m, missing.output);
    assert.doesNotMatch(missing.output, /Fatal error|exception/, missing.output);
  } finally {
    host.close();
    removeScratch(where.scratch);
  }
});

test('the push notifier of the default composition lists at most once per tick, and only with a subscription', {timeout: 300_000}, async () => {
  const {where, host, lists} = await bare('web-push-');
  const push = path.join(where.confDir, 'push.json');
  let front: Awaited<ReturnType<typeof startFront>> | null = null;
  try {
    front = await startFront(where.env, where.port);
    const window = async (): Promise<number> => { const start = lists(); await sleep(15_500); return lists() - start; };
    await sleep(2000);   // the start's own listing rounds
    const token = fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim();
    const one = lists();
    const listed = parseResponse((await exchange(where.port, `GET /api/sessions HTTP/1.1\r\nHost: ${HOST}\r\n` +
      `Authorization: Bearer ${token}\r\nConnection: close\r\n\r\n`, {first: 45_000})).data);
    assert.equal(listed.status, 200, listed.body.toString('utf8'));
    // one native listing round, as GET /api/sessions runs it: its host `list` requests
    const perRound = lists() - one;
    assert.ok(perRound >= 1, 'a listing round asks the PTY host');
    const without = await window();
    fs.writeFileSync(push, JSON.stringify([{endpoint: 'https://fcm.googleapis.com/fcm/send/web-test',
      keys: {p256dh: 'B'.repeat(87), auth: 'A'.repeat(22)}}]), {mode: 0o600});
    await sleep(5500);   // the tick in progress
    const withSub = await window();
    const extra = withSub - without;
    // three ticks of five seconds in the window, a fourth when a tick falls on its edge: at most one listing round
    // each (a round may ask the host fewer times than GET /api/sessions did, never more), and the notifier did run
    assert.ok(extra >= 3 && extra <= 4 * perRound,
      `host lists of the notifier in 15.5 s: ${extra}, ${perRound} per round (${withSub} with a subscription, ${without} without)`);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n--- mesh-web output ---\n${front?.output() ?? ''}`, {cause: error});
  } finally {
    await front?.stop();
    host.close();
    removeScratch(where.scratch);
  }
});
