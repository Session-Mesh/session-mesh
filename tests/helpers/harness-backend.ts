// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Which web server the Node test harness starts: MESH_HARNESS_BACKEND=native (the default) runs the OCaml
// front server mesh-web (MESH_WEB_CMD, tests/native-probe.ts) on its own, with no server.py behind it: the
// routes it still forwards are then answered 502. A missing mesh-web fails the run, as every native probe does.
// Recording only, removed with server.py: MESH_HARNESS_BACKEND=python runs `${MESH_PYTHON:-python3} server.py`
// from runServer (tests/mesh-server-lib.ts), to record the answers of tests/fixtures/golden/ with
// MESH_WRITE_VECTORS=1. terminal-browser-lib.ts and http-harness.ts always start mesh-web.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {nativeProbe} from '../native-probe.ts';
import {isBindCollision} from './bind-retry.ts';

export type HarnessBackend = 'python' | 'native';

const REPO = path.resolve(import.meta.dirname, '..', '..');

/** The backend MESH_HARNESS_BACKEND selects; unset or empty is native, any other value throws. */
export function harnessBackend(env: NodeJS.ProcessEnv = process.env): HarnessBackend {
  const value = env.MESH_HARNESS_BACKEND ?? '';
  if (value === '' || value === 'native') return 'native';
  if (value === 'python') return 'python';
  throw new Error(`MESH_HARNESS_BACKEND must be python or native (got ${JSON.stringify(value)})`);
}

/** The command that starts the web server of `backend`, run with its working directory at `root`.
 * native: mesh-web serving `root`/static (it takes the directory above as its install directory, where
 * server.py's helpers live). */
export function serverArgv(backend: HarnessBackend = harnessBackend(), root = REPO,
  env: NodeJS.ProcessEnv = process.env): string[] {
  if (backend === 'python') return [env.MESH_PYTHON || 'python3', 'server.py'];
  return [nativeProbe('MESH_WEB_CMD', {env}), path.join(root, 'static')];
}

/** The name the failures and logs give the server of `backend`. */
export const serverName = (backend: HarnessBackend = harnessBackend()): string =>
  backend === 'python' ? 'server.py' : 'mesh-web';

/** Whether the output of a server of `backend` that exited shows that another listener took its port: the loose
 * test the python start has always used, or the bind errors mesh-web prints (tests/helpers/bind-retry.ts). */
export const lostPort = (output: string, backend: HarnessBackend = harnessBackend()): boolean =>
  backend === 'python' ? /address already in use/i.test(output) : isBindCollision(output);

/** What load_token in server.py does at each start, which mesh-web does not: create the master token file when
 * nothing is under its name (24 random bytes in base64url, 0600; an existing file or link is left alone), then
 * set the configuration directory to 0700 and the token to 0600, ignoring a failure as server.py does (it only
 * warns). mesh-web refuses a configuration directory that is not private. */
export function ensureMasterToken(confDir: string): void {
  fs.mkdirSync(confDir, {recursive: true, mode: 0o700});
  const file = path.join(confDir, 'token');
  if (!fs.lstatSync(file, {throwIfNoEntry: false})) {
    try {
      fs.writeFileSync(file, `${randomBytes(24).toString('base64url')}\n`, {mode: 0o600, flag: 'wx'});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  for (const [entry, mode] of [[confDir, 0o700], [file, 0o600]] as const) {
    try { fs.chmodSync(entry, mode); } catch { /* not ours: server.py warns and goes on */ }
  }
}

/** Prepare a start on `backend`: the native one needs the master token file in `confDir`. */
export function prepareStart(confDir: string, backend: HarnessBackend = harnessBackend()): void {
  if (backend === 'native') ensureMasterToken(confDir);
}
