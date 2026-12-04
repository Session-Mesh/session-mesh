// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Full-suite scratch allocation (scripts/test-tmpdir.sh, mesh_prepare_test_tmpdir) honors an
// explicit short canonical parent: private directory, real AF_UNIX bind headroom, refusal of
// unsafe parents before any allocation.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

function invoke(value: string | null) {
  const env: NodeJS.ProcessEnv = {...process.env};
  if (value === null) delete env.TMPDIR;
  else env.TMPDIR = value;
  return spawnSync('bash', ['-ec', 'source "$1"; mesh_prepare_test_tmpdir; printf "%s\\n" "$TMPDIR"',
    'scratch', path.join(ROOT, 'scripts/test-tmpdir.sh')], {env, encoding: 'utf8', timeout: 5000});
}

// Binds a real AF_UNIX socket at `target`; resolves with the bind error, if any, and whether a socket
// file existed at exactly `target` while it was bound (a long path may be silently truncated by libuv
// and bound somewhere else; closing the server removes whatever it created).
function bindAt(target: string): Promise<{error: NodeJS.ErrnoException | null; atTarget: boolean}> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', error => resolve({error: error as NodeJS.ErrnoException, atTarget: false}));
    server.listen(target, () => {
      const atTarget = fs.existsSync(target);
      server.close(() => resolve({error: null, atTarget}));
    });
  });
}
async function bind(target: string): Promise<NodeJS.ErrnoException | null> { return (await bindAt(target)).error; }

let parent: string;
beforeEach(() => { parent = fs.mkdtempSync(path.join('/tmp', 'dt-')); });
afterEach(() => { fs.rmSync(parent, {recursive: true, force: true}); });

function sorted(dir: string): string[] { return fs.readdirSync(dir).sort(); }

test('the full test wrapper prepares scratch before installing frontend dependencies', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'test-local.sh'), 'utf8');
  const helper = /^prepare_scratch\(\) \{\n(.*?)^\}/ms.exec(source)?.[1];
  assert.ok(helper);
  assert.match(helper, /^  mesh_prepare_test_tmpdir$/m);
  const entry = source.slice(source.indexOf('\nrequire_tools\n'));
  const scratch = entry.indexOf('\nprepare_scratch\n');
  assert.ok(scratch >= 0, 'the wrapper prepares scratch');
  assert.ok(entry.indexOf('\nfrontend_checks\n') > scratch, 'the full wrapper checks the frontend after scratch preparation');
  assert.ok(entry.indexOf('npm ci') > scratch, 'the Node-only target runs npm after scratch preparation');
  assert.ok(!source.includes('mktemp -d /tmp/smt.'));
});

describe('short parent, private directory and real socket headroom', () => {
  for (const custom of [false, true, 'maximum'] as const) {
    test(`custom=${custom}`, async () => {
      let base = parent;
      if (custom === 'maximum') {
        base = path.join(parent, 'x'.repeat(27 - parent.length));
        fs.mkdirSync(base);
        assert.equal(Buffer.byteLength(base), 28);
      }
      const result = invoke(custom ? base : null);
      assert.equal(result.status, 0, result.stderr);
      const created = result.stdout.trim();
      try {
        assert.equal(path.dirname(created), custom ? base : '/tmp');
        assert.equal(fs.statSync(created).mode & 0o777, 0o700);
        // Longest relevant nested PTY fixture path, with real bind proof.
        const runtime = path.join(created, 'smesh-12345678', 'home', 't42-12345678', 'session-mesh');
        fs.mkdirSync(runtime, {recursive: true});
        const target = path.join(runtime, 'ptyhost.sock');
        assert.equal(await bind(target), null);
        fs.rmSync(target, {force: true});
      } finally {
        fs.rmSync(created, {recursive: true, force: true});
      }
    });
  }
});

describe('an invalid parent fails before allocation', () => {
  for (const kind of ['empty', 'relative', 'missing', 'file', 'symlink', 'alias', 'long', 'unicode-bytes']) {
    test(kind, () => {
      const file = path.join(parent, 'file');
      fs.writeFileSync(file, '');
      const link = path.join(parent, 'link');
      fs.symlinkSync(parent, link);
      const long = path.join(parent, 'x'.repeat(40));
      fs.mkdirSync(long);
      const unicode = path.join(parent, 'é'.repeat(12));
      fs.mkdirSync(unicode);
      const values: Record<string, string> = {empty: '', relative: 'relative', missing: path.join(parent, 'missing'),
        file, symlink: link, alias: `${parent}/../${path.basename(parent)}`, long, 'unicode-bytes': unicode};
      const before = sorted(parent);
      const result = invoke(values[kind]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /test scratch/);
      assert.deepEqual(sorted(parent), before);
    });
  }
});

describe('the full entry', () => {
  test('prepares the scratch directory before npm and takes none of its own', () => {
    const source = fs.readFileSync(path.join(ROOT, 'scripts/test-local.sh'), 'utf8');
    assert.ok(source.indexOf('mesh_prepare_test_tmpdir') >= 0);
    assert.ok(source.indexOf('mesh_prepare_test_tmpdir') < source.indexOf('npm ci'));
    assert.ok(!source.includes('mktemp -d /tmp/smt.'));
  });
});

describe('pinned dune interop socket boundary', () => {
  for (const parentBytes of [28, 29, 32]) {
    test(`${parentBytes} bytes`, async () => {
      const base = path.join(parent, 'x'.repeat(parentBytes - 1 - Buffer.byteLength(parent)));
      fs.mkdirSync(base);
      assert.equal(Buffer.byteLength(base), parentBytes);
      const before = sorted(base);
      const result = invoke(base);
      let created: string;
      if (parentBytes > 28) {
        assert.notEqual(result.status, 0, 'unsafe Dune interop parent was accepted');
        assert.match(result.stderr, /test scratch/);
        assert.deepEqual(sorted(base), before);
        // Counterfactual full/Dune/interop nesting: the actual bind refuses it.
        created = path.join(base, 'sm.123456');
        fs.mkdirSync(created);
      } else {
        assert.equal(result.status, 0, result.stderr);
        created = result.stdout.trim();
      }
      // Pinned Dune 3.24.2 dtemp.ml/Temp.try_paths: build_%06x_dune; interop fixture:
      // pd-home- + eight characters, then runtime.
      const runtime = path.join(created, 'build_123456_dune', 'pd-home-12345678', 'runtime', 'session-mesh');
      fs.mkdirSync(runtime, {recursive: true});
      const target = path.join(runtime, 'ptyhost.sock');
      assert.equal(Buffer.byteLength(target), parentBytes + 79);
      if (parentBytes === 28) assert.equal(await bind(target), null);
      // At exactly 108 bytes the path fills Linux's sun_path without its NUL: only the size is proven,
      // because the platforms differ (Python, OCaml and macOS refuse it; macOS's sun_path holds 104 bytes,
      // so its portable limit is lower still). Beyond 108 bytes libuv does not refuse: it truncates the path
      // and binds at a different place, so the bind must either fail or not create the socket as named.
      else if (Buffer.byteLength(target) > 108) {
        const {error, atTarget} = await bindAt(target);
        assert.ok(error !== null || !atTarget, `over-long AF_UNIX path bound as is (${Buffer.byteLength(target)} bytes)`);
      }
    });
  }
});
