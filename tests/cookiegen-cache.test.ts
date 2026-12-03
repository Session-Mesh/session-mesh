// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// cookiegen.Generation, server.py's cache of the cookie generation: a file replaced while it is read
// (mesh-web raising the generation from another process) is read again on the next call, never kept
// under the new file's key with the value read before the replacement.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');

const SCRIPT = `
import sys
from pathlib import Path
import cookiegen
p = Path(sys.argv[1]) / "cookie-generation"
cookiegen._write(p, 0)
g = cookiegen.Generation(p)
assert g.current() == 0
cookiegen._write(p, 1)                       # a logout-all
original = cookiegen.read
def racing(path):
    value = original(path)
    cookiegen._write(path, 2)                # another one, while this read runs
    return value
cookiegen.read = racing
first = g.current()
cookiegen.read = original
print(first, g.current())
`;

test('a generation replaced during its read is read again on the next call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cookiegen-'));
  try {
    const result = spawnSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(REPO)})\n${SCRIPT}`, dir],
      {cwd: REPO, encoding: 'utf8', timeout: 30_000});
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.trim(), '1 2', 'the second call sees the generation raised during the first read');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
