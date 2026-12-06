// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// scripts/agy-setup.sh install finds the mesh-platform that writes the plugin: run from outside the checkout, with
// no MESH_BIN_DIR, no mesh-platform on PATH and no opam, it takes the one of the checkout's local switch
// (<checkout>/_opam/bin); MESH_MESH_PLATFORM_CMD still wins over it.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'agy-setup.sh');
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-setup-')));
after(() => fs.rmSync(top, {recursive: true, force: true}));

// A checkout with the script alone and a recording mesh-platform in its local switch, a fake agy and an empty PATH
// directory; returns what each mesh-platform recorded.
function world(name: string) {
  const root = path.join(top, name);
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(path.join(checkout, 'scripts'), {recursive: true});
  fs.copyFileSync(SCRIPT, path.join(checkout, 'scripts', 'agy-setup.sh'));
  const record = (where: string, tag: string) => {
    fs.mkdirSync(path.dirname(where), {recursive: true});
    fs.writeFileSync(where, `#!/bin/sh\necho ${tag} >> "${root}/ran"\nmkdir -p "$3"\n`, {mode: 0o755});
  };
  record(path.join(checkout, '_opam', 'bin', 'mesh-platform'), 'local-switch');
  record(path.join(root, 'explicit', 'mesh-platform'), 'explicit');
  fs.writeFileSync(path.join(root, 'agy'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const run = (extra: Record<string, string> = {}) => spawnSync('/bin/bash', [path.join(checkout, 'scripts', 'agy-setup.sh'), 'install'], {
    cwd: root, encoding: 'utf8',
    env: {PATH: '/usr/bin:/bin', HOME: root, MESH_AGY: path.join(root, 'agy'), ...extra},
  });
  const ran = () => fs.existsSync(path.join(root, 'ran')) ? fs.readFileSync(path.join(root, 'ran'), 'utf8').trim() : '';
  return {root, run, ran};
}

test('agy-setup install falls back to the checkout-local switch', () => {
  const w = world('local');
  const result = w.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(w.ran(), 'local-switch');
});

test('MESH_MESH_PLATFORM_CMD wins over the checkout-local switch', () => {
  const w = world('explicit');
  const result = w.run({MESH_MESH_PLATFORM_CMD: path.join(w.root, 'explicit', 'mesh-platform')});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(w.ran(), 'explicit');
});
