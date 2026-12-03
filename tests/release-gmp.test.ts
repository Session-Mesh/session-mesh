// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// scripts/build-gmp.sh (the pinned, static GMP of mesh-web), and what scripts/bootstrap.sh does with
// it when MESH_GMP_PREFIX is set. curl, sha256sum, cc, xz, configure, make and opam are stand-ins,
// so nothing is downloaded or compiled and no opam switch is touched.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {GMP_PIN, gmpStandIns} from './helpers/gmp-stand-ins.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(REPO, 'scripts', 'build-gmp.sh');

let scratch = '';
let counter = 0;

function fresh(name: string): string {
  const dir = path.join(scratch, `${name}-${counter++}`);
  fs.mkdirSync(dir, {recursive: true});
  return dir;
}

function tool(bin: string, name: string, text: string): void {
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(path.join(bin, name), text, {mode: 0o700});
}

// curl records its arguments in $CURL_ARGS; sha256sum prints $FAKE_SHA (default: the pin); `cc
// --version` prints $FAKE_CC_VERSION; xz and make are those of the shared stand-ins.
function gmpTools(): string {
  const bin = fresh('bin');
  tool(bin, 'curl', '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$CURL_ARGS"\nwhile [ "$#" -gt 0 ]; do [ "$1" = -o ] && : > "$2"; shift; done\n');
  tool(bin, 'sha256sum', `#!/bin/sh\necho "\${FAKE_SHA:-${GMP_PIN}}  -"\n`);
  tool(bin, 'cc', '#!/bin/sh\n[ "$1" = --version ] && { echo "${FAKE_CC_VERSION:-fakecc 1.0}"; echo second line; exit 0; }\nexit 0\n');
  gmpStandIns(bin);
  return bin;
}

interface Run {status: number | null; output: string; curl: string; make: string}

function buildGmp(bin: string, prefix: string, extra: NodeJS.ProcessEnv = {}, script = SCRIPT): Run {
  const log = fresh('log');
  const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, CURL_ARGS: path.join(log, 'curl'), MAKE_CALLS: path.join(log, 'make'), ...extra};
  fs.writeFileSync(env.CURL_ARGS as string, '');
  fs.writeFileSync(env.MAKE_CALLS as string, '');
  const result = spawnSync('bash', [script, prefix], {env, encoding: 'utf8'});
  return {status: result.status, output: result.stdout + result.stderr,
    curl: fs.readFileSync(env.CURL_ARGS as string, 'utf8'), make: fs.readFileSync(env.MAKE_CALLS as string, 'utf8')};
}

before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'release-gmp-'));
});

after(() => {
  fs.rmSync(scratch, {recursive: true, force: true});
});

describe('build-gmp.sh', () => {
  test('is executable', () => {
    fs.accessSync(SCRIPT, fs.constants.X_OK);
  });

  test('builds a static library only, for the generic architecture, tested before it is installed', () => {
    const prefix = path.join(fresh('prefix'), 'mesh-gmp');
    const run = buildGmp(gmpTools(), prefix);
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /GMP 6\.3\.0 built in /);
    assert.deepEqual(fs.readdirSync(path.join(prefix, 'lib')).sort(), ['libgmp.a', 'pkgconfig']);
    assert.ok(fs.existsSync(path.join(prefix, 'include', 'gmp.h')));
    assert.ok(fs.existsSync(path.join(prefix, '.mesh-gmp-prefix')));
    const pc = fs.readFileSync(path.join(prefix, 'lib', 'pkgconfig', 'gmp.pc'), 'utf8');
    assert.match(pc, new RegExp(`^prefix=${fs.realpathSync(prefix).replaceAll('/', '\\/')}$`, 'm'));
    assert.match(pc, /^Libs: -L\$\{libdir\} -lgmp$/m);
    const configure = /^configure (.*)$/m.exec(run.make)?.[1] ?? '';
    assert.match(configure, /--build=x86_64-pc-linux-gnu /, 'configfsf.guess, not the CPU-specific config.guess');
    for (const flag of ['--disable-shared', '--enable-static', '--disable-cxx', '--with-pic']) assert.ok(configure.includes(flag), flag);
    const makes = run.make.split('\n').filter((line) => line.startsWith('make '));
    assert.equal(makes.length, 3, run.make);
    assert.match(makes[0] ?? '', /^make -C \S+ -j\d+$/);
    assert.match(makes[1] ?? '', /^make -C \S+ -j\d+ check$/);
    assert.match(makes[2] ?? '', /^make -C \S+ install$/);
  });

  test('installs nothing when GMP\'s tests fail', () => {
    const prefix = fresh('check-fails');
    const run = buildGmp(gmpTools(), prefix, {FAKE_MAKE_FAIL: 'check'});
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /GMP's tests failed/);
    assert.deepEqual(fs.readdirSync(prefix), []);
  });

  test('refuses a build that installs a shared library', () => {
    const prefix = fresh('shared');
    const run = buildGmp(gmpTools(), prefix, {FAKE_GMP_SHARED: '1'});
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /installed a shared library/);
    assert.deepEqual(fs.readdirSync(prefix), []);
  });

  test('refuses a prefix containing whitespace', () => {
    const prefix = path.join(fresh('ws'), 'with space');
    const run = buildGmp(gmpTools(), prefix);
    assert.equal(run.status, 2, run.output);
    assert.match(run.output, /must not contain whitespace/);
    assert.equal(fs.existsSync(prefix), false);
    assert.equal(run.curl, '');
  });

  test('refuses a non-empty directory it did not create and leaves every file of it alone', () => {
    const prefix = fresh('foreign');
    fs.mkdirSync(path.join(prefix, 'lib'));
    fs.writeFileSync(path.join(prefix, 'lib', 'libgmp.a'), 'mine');
    const run = buildGmp(gmpTools(), prefix);
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /is not empty and was not created by this script; use a dedicated directory/);
    assert.equal(run.curl, '', 'nothing is downloaded');
    assert.equal(fs.readFileSync(path.join(prefix, 'lib', 'libgmp.a'), 'utf8'), 'mine');
    assert.equal(fs.existsSync(path.join(prefix, '.mesh-gmp-prefix')), false);
  });

  test('replaces only the files it installs in a directory it made', () => {
    const bin = gmpTools();
    const prefix = fresh('own');
    assert.equal(buildGmp(bin, prefix).status, 0);
    fs.writeFileSync(path.join(prefix, 'lib', 'keep.a'), 'kept');
    const run = buildGmp(bin, prefix, {FAKE_CC_VERSION: 'other cc 2.0'});
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /built in/);
    assert.equal(fs.readFileSync(path.join(prefix, 'lib', 'keep.a'), 'utf8'), 'kept');
  });

  test('refuses an archive that does not match the pinned SHA-256, and builds nothing', () => {
    const prefix = fresh('mismatch');
    const run = buildGmp(gmpTools(), prefix, {FAKE_SHA: '0'.repeat(64)});
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /does not match its pinned SHA-256/);
    assert.deepEqual(fs.readdirSync(prefix), []);
    assert.equal(run.make, '', 'nothing is configured or compiled');
  });

  test('refuses a malformed pin', () => {
    for (const [name, line] of [['short-hash', `${'a'.repeat(63)}  https://ftp.gnu.org/gnu/gmp/gmp-6.3.0.tar.xz`],
      ['http', `${GMP_PIN}  http://ftp.gnu.org/gnu/gmp/gmp-6.3.0.tar.xz`],
      ['not-xz', `${GMP_PIN}  https://ftp.gnu.org/gnu/gmp/gmp-6.3.0.tar.bz2`], ['empty', '']] as const) {
      const copy = fresh(`pin-${name}`);
      fs.mkdirSync(path.join(copy, 'bundle'));
      fs.copyFileSync(SCRIPT, path.join(copy, 'build-gmp.sh'));
      fs.writeFileSync(path.join(copy, 'bundle', 'gmp.sha256'), `${line}\n`);
      const prefix = fresh('prefix');
      const run = buildGmp(gmpTools(), prefix, {}, path.join(copy, 'build-gmp.sh'));
      assert.equal(run.status, 1, `${name}: ${run.output}`);
      assert.match(run.output, /bad pin in /, name);
      assert.equal(run.curl, '', name);
      assert.deepEqual(fs.readdirSync(prefix), [], name);
    }
  });

  test('downloads over https only, redirects included', () => {
    const run = buildGmp(gmpTools(), fresh('curl'));
    assert.equal(run.status, 0, run.output);
    assert.match(run.curl, /--proto =https --proto-redir =https /);
  });

  test('skips the build when the version, flags, compiler and target are unchanged, rebuilds when one changes', () => {
    const bin = gmpTools();
    const prefix = fresh('stamp');
    assert.match(buildGmp(bin, prefix).output, /built in/);
    assert.match(buildGmp(bin, prefix).output, /already built/);
    assert.match(buildGmp(bin, prefix, {FAKE_CC_VERSION: 'fakecc 2.0'}).output, /built in/, 'a new compiler version');
    assert.match(buildGmp(bin, prefix, {FAKE_CC_VERSION: 'fakecc 2.0', MACOSX_DEPLOYMENT_TARGET: '13.5'}).output, /built in/, 'a new deployment target');
    assert.match(buildGmp(bin, prefix, {FAKE_CC_VERSION: 'fakecc 2.0', MACOSX_DEPLOYMENT_TARGET: '13.5'}).output, /already built/);
    const stamp = fs.readFileSync(path.join(prefix, 'stamp'), 'utf8');
    assert.match(stamp, /\[fakecc 2\.0\] target=13\.5$/);
    assert.match(stamp, /--disable-shared/);
  });
});

// bootstrap.sh with MESH_GMP_PREFIX: opam is a recorder. `opam var --switch=S lib` names $FAKE_LIB;
// `opam reinstall` and the dependency step (--deps-only) write $FAKE_CMXA there as zarith's archive
// when it is set. The switch exists and already reads only the opam repository at the commit of
// scripts/release-pins.sh.
const PINNED_OPAM_REPOSITORY = /^opam_repository="([^"]+)"$/m.exec(fs.readFileSync(path.join(REPO, 'scripts', 'release-pins.sh'), 'utf8'))?.[1] ?? '';
const FAKE_OPAM = `#!/bin/sh
printf '%s\\n' "$*" >> "$OPAM_CALLS"
case "$*" in
  'switch list --short'*) echo fake-switch ;;
  'repository list --switch=fake-switch --short'*) echo default ;;
  'repository list --all'*) echo '# Repository # Url # Switches(rank)'; echo 'default ${PINNED_OPAM_REPOSITORY} fake-switch' ;;
  *'ocamlc -version') echo 5.3.0 ;;
  'pin list --switch=fake-switch --short') ;;
  *'var --switch=fake-switch lib') echo "$FAKE_LIB" ;;
  'reinstall --switch=fake-switch zarith'*) if [ -n "\${FAKE_CMXA+x}" ]; then mkdir -p "$FAKE_LIB/zarith"; printf '%s' "$FAKE_CMXA" > "$FAKE_LIB/zarith/zarith.cmxa"; fi ;;
  *--deps-only*) if [ -n "\${FAKE_DEPS_CMXA+x}" ]; then mkdir -p "$FAKE_LIB/zarith"; printf '%s' "$FAKE_DEPS_CMXA" > "$FAKE_LIB/zarith/zarith.cmxa"; fi ;;
esac
`;

describe('bootstrap.sh with MESH_GMP_PREFIX', () => {
  function bootstrap(name: string, cmxaBefore: string | null, cmxaReinstalled: string | null, cmxaAfterDeps: string | null) {
    const bin = gmpTools();
    tool(bin, 'opam', FAKE_OPAM);
    const root = fresh(name);
    const prefix = path.join(fs.realpathSync(root), 'mesh-gmp');
    const lib = path.join(root, 'lib');
    fs.mkdirSync(path.join(lib, 'zarith'), {recursive: true});
    if (cmxaBefore !== null) fs.writeFileSync(path.join(lib, 'zarith', 'zarith.cmxa'), cmxaBefore.replaceAll('@PREFIX@', prefix));
    const calls = path.join(root, 'calls');
    fs.writeFileSync(calls, '');
    const extra: NodeJS.ProcessEnv = {OPAM_CALLS: calls, MESH_OPAM_SWITCH: 'fake-switch', MESH_GMP_PREFIX: prefix, FAKE_LIB: lib,
      // The SQLite of mesh-history is release-sqlite.test.ts's: not built here, whatever the caller's environment.
      MESH_SQLITE_PREFIX: ''};
    if (cmxaReinstalled !== null) extra.FAKE_CMXA = cmxaReinstalled.replaceAll('@PREFIX@', prefix);
    if (cmxaAfterDeps !== null) extra.FAKE_DEPS_CMXA = cmxaAfterDeps.replaceAll('@PREFIX@', prefix);
    const log = fresh('log');
    const env = {...process.env, PATH: `${bin}:${process.env.PATH}`, CURL_ARGS: path.join(log, 'curl'), MAKE_CALLS: path.join(log, 'make'), ...extra};
    fs.writeFileSync(env.CURL_ARGS as string, '');
    const result = spawnSync('bash', ['scripts/bootstrap.sh', '--deps-only'], {cwd: REPO, env, encoding: 'utf8'});
    return {status: result.status, output: result.stdout + result.stderr, prefix,
      calls: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean)};
  }

  test('builds the prefix and leaves a zarith linked against it as it is', () => {
    const run = bootstrap('linked', '-L@PREFIX@/lib -lgmp', null, null);
    assert.equal(run.status, 0, run.output);
    assert.ok(fs.existsSync(path.join(run.prefix, 'lib', 'libgmp.a')));
    assert.ok(run.calls.some((call) => call.includes('--deps-only')), run.calls.join('\n'));
    assert.ok(run.calls.every((call) => !call.startsWith('reinstall')), run.calls.join('\n'));
  });

  test('rebuilds, before the dependency step, a zarith installed against another GMP', () => {
    const run = bootstrap('rebuilt', '-L/opt/homebrew/lib -lgmp', '-L@PREFIX@/lib -lgmp', null);
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /zarith binding of 'fake-switch' is not linked against .*mesh-gmp; rebuilding it/);
    const reinstall = run.calls.findIndex((call) => call.startsWith('reinstall --switch=fake-switch zarith'));
    const deps = run.calls.findIndex((call) => call.includes('--deps-only'));
    assert.ok(reinstall >= 0 && reinstall < deps, run.calls.join('\n'));
  });

  test('refuses a zarith that is still not linked against the prefix after the dependency step', () => {
    const run = bootstrap('after', null, null, '-lgmp');
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /zarith binding of 'fake-switch' is not linked against .*mesh-gmp; use a switch without it/);
    assert.doesNotMatch(run.output, /dependencies installed/);
  });

  test('without MESH_GMP_PREFIX, builds no GMP and checks no zarith', () => {
    const bin = gmpTools();
    tool(bin, 'opam', FAKE_OPAM);
    const root = fresh('unset');
    const lib = path.join(root, 'lib');
    fs.mkdirSync(path.join(lib, 'zarith'), {recursive: true});
    fs.writeFileSync(path.join(lib, 'zarith', 'zarith.cmxa'), '-lgmp');
    const calls = path.join(root, 'calls');
    fs.writeFileSync(calls, '');
    const log = fresh('log');
    const env: NodeJS.ProcessEnv = {...process.env, PATH: `${bin}:${process.env.PATH}`, OPAM_CALLS: calls, MESH_OPAM_SWITCH: 'fake-switch',
      FAKE_LIB: lib, CURL_ARGS: path.join(log, 'curl'), MAKE_CALLS: path.join(log, 'make')};
    delete env.MESH_GMP_PREFIX;
    delete env.MESH_SQLITE_PREFIX;
    fs.writeFileSync(env.CURL_ARGS as string, '');
    const result = spawnSync('bash', ['scripts/bootstrap.sh', '--deps-only'], {cwd: REPO, env, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(env.CURL_ARGS as string, 'utf8'), '', 'nothing is downloaded');
    assert.ok(!fs.readFileSync(calls, 'utf8').includes('reinstall'));
  });
});
