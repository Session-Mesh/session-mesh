// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('bundle doctor checks native targets behind its web and PTY wrappers', () => {
  const bundle = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-bundle-doctor-'));
  try {
    for (const dir of ['bin', 'libexec', 'runtime/node/bin']) fs.mkdirSync(path.join(bundle, dir), {recursive: true});
    for (const name of ['mesh', 'env.sh']) {
      fs.copyFileSync(path.join(root, 'scripts/bundle', name), path.join(bundle, name));
    }
    for (const name of ['mesh-web', 'mesh-ptyhost', 'mesh-board-mcp', 'mesh-event', 'work-read', 'work-write']) {
      const wrapper = path.join(bundle, 'bin', name);
      fs.writeFileSync(wrapper, '#!/bin/sh\nexit 0\n', {mode: 0o755});
    }
    const node = path.join(bundle, 'runtime/node/bin/node');
    fs.writeFileSync(node, '#!/bin/sh\nexit 0\n', {mode: 0o755});
    const doctor = () => spawnSync('bash', [path.join(bundle, 'mesh'), 'doctor'], {encoding: 'utf8'});
    assert.match(doctor().stderr, /no native mesh-web/);
    for (const name of ['mesh-web', 'mesh-ptyhost']) {
      fs.writeFileSync(path.join(bundle, 'libexec', name), '#!/bin/sh\nexit 0\n', {mode: 0o755});
    }
    const result = doctor();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Native programs: OK/);
  } finally {
    fs.rmSync(bundle, {recursive: true, force: true});
  }
});
