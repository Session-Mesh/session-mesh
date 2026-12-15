// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The web server the Node test harness starts: the OCaml front server mesh-web (MESH_WEB_CMD,
// tests/native-probe.ts), run on its own. A missing mesh-web fails the run, as every native probe does.
// runServer (tests/mesh-server-lib.ts), terminal-browser-lib.ts and http-harness.ts start it from here.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {nativeProbe} from '../native-probe.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..');

/** The command that starts mesh-web serving `root`/static (it takes the directory above as its install directory),
 * run with its working directory at `root`. */
export function serverArgv(root = REPO, env: NodeJS.ProcessEnv = process.env): string[] {
  return [nativeProbe('MESH_WEB_CMD', {env}), path.join(root, 'static')];
}

/** What load_token in server.py did at each start, which mesh-web does not: create the master token file when nothing
 * is under its name (24 random bytes in base64url, 0600; an existing file or link is left alone), then set the
 * configuration directory to 0700 and the token to 0600, ignoring a failure as server.py did (it only warned).
 * mesh-web refuses a configuration directory that is not private. */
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
    try { fs.chmodSync(entry, mode); } catch { /* not ours: server.py warned and went on */ }
  }
}

/** Prepare a mesh-web start: the master token file in `confDir`, which mesh-web reads but does not write. */
export function prepareStart(confDir: string): void {
  ensureMasterToken(confDir);
}

/** General UI fixtures start without setup notices. This empty directory supplies no forge credentials. */
export function prepareForgeWatch(confDir: string): void {
  const forgeWatch = path.join(confDir, 'forge-watch');
  if (!fs.lstatSync(forgeWatch, {throwIfNoEntry: false})) {
    fs.mkdirSync(path.join(forgeWatch, 'tokens'), {recursive: true, mode: 0o700});
  }
}
