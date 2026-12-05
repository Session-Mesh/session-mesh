// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The fixture of tests/vibe-sweeper-native.test.ts and tests/vibe-sweeper-differential.test.ts: a configuration directory whose
// mesh-vibe-hooks root holds the entries each rule of the sweeper has to judge, a PTY host that claims some of them, and
// mesh-web (no server.py) on both, in a private HOME and on a free port.
import fs from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import {removeScratch, scratchHome, type Scratch} from './mesh-server-lib.ts';
import {fakePtyHost, sleep, startFront, type Front} from './web-front-lib.ts';

export const CLAIMED = 'vibe-aaaaaaaaaaaaaaaaaaaaaaaa';
export const CLAIMED_LINK = 'vibe-bbbbbbbbbbbbbbbbbbbbbbbb';
const DAY = 24 * 3600;

/** A launch directory as the launch makes it: read-only, holding .vibe/hooks.toml. */
function launchDir(dir: string, inner?: (dir: string) => void): void {
  fs.mkdirSync(dir, {mode: 0o700});
  fs.mkdirSync(path.join(dir, '.vibe'), {mode: 0o700});
  fs.writeFileSync(path.join(dir, '.vibe', 'hooks.toml'), 'x', {mode: 0o400});
  inner?.(dir);
  fs.chmodSync(path.join(dir, '.vibe'), 0o500);
  fs.chmodSync(dir, 0o500);
}

function old(entry: string): void {
  const then = Date.now() / 1000 - DAY;
  fs.lutimesSync(entry, then, then);
}

export type Scenario = {root: string; outside: string; removed: string[]; kept: string[]};

/** The root and an unrelated directory that must come out unchanged. Entries (all older than the grace unless named young): */
export function buildScenario(confDir: string): Scenario {
  const root = path.join(confDir, 'mesh-vibe-hooks');
  const outside = path.join(confDir, 'outside');
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(outside, 'keep'), {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(outside, 'keep', 'file'), 'x');
  fs.chmodSync(path.join(outside, 'keep'), 0o500);
  const entry = (name: string): string => path.join(root, name);
  launchDir(entry(CLAIMED)); old(entry(CLAIMED));
  fs.symlinkSync(outside, entry(CLAIMED_LINK)); old(entry(CLAIMED_LINK));
  launchDir(entry('vibe-unclaimed-old')); old(entry('vibe-unclaimed-old'));
  launchDir(entry('vibe-unclaimed-young'));                      // a launch in flight
  fs.symlinkSync(outside, entry('vibe-link-to-dir')); old(entry('vibe-link-to-dir'));
  fs.symlinkSync(path.join(outside, 'keep', 'file'), entry('vibe-link-to-file')); old(entry('vibe-link-to-file'));
  fs.writeFileSync(entry('vibe-plain-file'), 'x'); old(entry('vibe-plain-file'));
  launchDir(entry('vibe-inner-link'), dir => {
    fs.chmodSync(path.join(dir, '.vibe'), 0o700);
    fs.symlinkSync(outside, path.join(dir, '.vibe', 'out'));
    fs.symlinkSync(outside, path.join(dir, 'out2'));
  });
  old(entry('vibe-inner-link'));
  return {root, outside, removed: [], kept: []};
}

export const names = (root: string): string[] => fs.readdirSync(root).sort();

/** What must not change: the names and the mode of the directory the links point at. */
export function outsideState(outside: string): unknown {
  const walk = (dir: string): unknown => fs.readdirSync(dir).sort().map(name => {
    const info = fs.lstatSync(path.join(dir, name));
    return [name, info.mode & 0o7777, info.isDirectory() ? walk(path.join(dir, name)) : null];
  });
  return [fs.lstatSync(outside).mode & 0o7777, walk(outside)];
}

export type Native = {where: Scratch; front: Front; host: net.Server; lists: () => number; stop: () => Promise<void>};

/** mesh-web (MESH_WEB_CMD) with a PTY host answering `list` with `listing()`; `prepare` builds the configuration directory
 * before the server starts (its start-up sweep is the first round). */
export async function startNative(listing: () => unknown, prepare: (confDir: string) => void): Promise<Native> {
  const where = await scratchHome('vibe-sweep-');
  let count = 0;
  let host: net.Server | undefined;
  let front: Front | undefined;
  try {
    host = await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'),
      () => { count += 1; return listing() as unknown[]; });
    fs.chmodSync(where.home, 0o700);
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), crypto.randomBytes(32).toString('hex') + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    prepare(where.confDir);
    front = await startFront(where.env, where.port);
  } catch (error) {
    host?.close();
    removeScratch(where.scratch);
    throw error;
  }
  const started = front;
  const server = host;
  const stop = async (): Promise<void> => { await started.stop(); server.close(); };
  return {where, front: started, host: server, lists: () => count, stop};
}

/** Poll until `done()` holds (a sweep is asynchronous), at most `ms`. */
export async function until(done: () => boolean, ms = 15000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (done()) return true;
    await sleep(50);
  }
  return done();
}
