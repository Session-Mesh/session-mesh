// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {qualifiedPi} from './helpers/qualified-pi.ts';

test('Pi qualification distinguishes ambient and explicitly selected executables', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-pi-version-'));
  const previous = process.env.PATH;
  const selected = process.env.MESH_PI_CMD;
  try {
    delete process.env.MESH_PI_CMD;
    process.env.PATH = dir;
    const pi = path.join(dir, 'pi');
    const version = (value: string) => fs.writeFileSync(pi, `#!/bin/sh\necho '${value}'\n`, {mode: 0o755});
    version('0.75.1');
    assert.equal(qualifiedPi(), undefined);
    assert.throws(() => qualifiedPi(pi), /requires Pi 1\.3\.0/);
    version('1.3.0');
    assert.equal(qualifiedPi(), pi);
    assert.equal(qualifiedPi(pi), pi);
    version('1.3.0-beta');
    assert.equal(qualifiedPi(), undefined);
    version('01.3.0');
    assert.equal(qualifiedPi(), undefined);
    version('2.0.0');
    assert.equal(qualifiedPi(), pi);
  } finally {
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    if (selected === undefined) delete process.env.MESH_PI_CMD; else process.env.MESH_PI_CMD = selected;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
