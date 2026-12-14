// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native test probes (docs/development.md, "Native test probes"): the list format that
// scripts/native-probes.sh accepts and refuses, its build and env commands with a stub dune, and
// nativeProbe() of tests/native-probe.ts. The first test resolves every probe of the committed
// list: in the CI frontend job each one is set by the workflow, so a probe that the native job did
// not build or hand over fails here, whatever the test that uses it does.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';
import {NATIVE_PROBES_LIST, REPO, nativeProbe, nativeProbeEntries} from './native-probe.ts';

const SCRIPT = path.join(REPO, 'scripts', 'native-probes.sh');

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'native-probes-'));
}

function withScratch(check: (dir: string) => void): void {
  const dir = scratch();
  try {
    check(dir);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

function writeList(dir: string, text: string): string {
  const list = path.join(dir, 'native-probes.txt');
  fs.writeFileSync(list, text);
  return list;
}

function run(args: string[], options: {cwd?: string; env?: NodeJS.ProcessEnv} = {}) {
  const result = spawnSync('bash', [SCRIPT, ...args], {cwd: options.cwd ?? REPO, encoding: 'utf8',
    env: {PATH: process.env.PATH, ...options.env}});
  return {status: result.status, stdout: result.stdout, stderr: result.stderr};
}

test('every probe of the committed list resolves to an executable program', () => {
  for (const {variable} of nativeProbeEntries()) {
    const program = nativeProbe(variable);
    assert.ok(path.isAbsolute(program), `${variable}: ${program}`);
    fs.accessSync(program, fs.constants.X_OK);
  }
});

describe('the probe list format', () => {
  test('accepts entries with comments, blank lines and any blanks between the fields', () => {
    withScratch(dir => {
      const list = writeList(dir, '# a comment\n\nMESH_A_CMD bin/a_main.exe # trailing\n  MESH_B2_CMD\t\tlaunch/test/args/b-probe.exe  \nMESH_C websocket/c.exe');
      assert.deepEqual(nativeProbeEntries(list), [
        {variable: 'MESH_A_CMD', target: 'bin/a_main.exe'},
        {variable: 'MESH_B2_CMD', target: 'launch/test/args/b-probe.exe'},
        {variable: 'MESH_C', target: 'websocket/c.exe'},
      ]);
    });
  });

  test('an empty list or one with comments only has no entry', () => {
    withScratch(dir => {
      assert.deepEqual(nativeProbeEntries(writeList(dir, '')), []);
      assert.deepEqual(nativeProbeEntries(writeList(dir, '# nothing yet\n\n   \n')), []);
    });
  });

  const refused: Array<[string, string, RegExp]> = [
    ['one field', 'MESH_A_CMD\n', /expected 'VARIABLE TARGET', got 1 field/],
    ['three fields', 'MESH_A_CMD bin/a.exe extra\n', /got 3 field/],
    ['a variable outside MESH_', 'PATH bin/a.exe\n', /does not start with MESH_/],
    ['a lower case variable', 'MESH_a bin/a.exe\n', /upper case letters/],
    ['a variable with a dash', 'MESH_A-B bin/a.exe\n', /upper case letters/],
    ['an absolute target', 'MESH_A /bin/a.exe\n', /not a plain path/],
    ['a ./ target', 'MESH_A ./bin/a.exe\n', /not a plain path/],
    ['a /./ target', 'MESH_A bin/./a.exe\n', /not a plain path/],
    ['a // target', 'MESH_A bin//a.exe\n', /not a plain path/],
    ['a .. target', 'MESH_A ../a.exe\n', /contains \.\./],
    ['a nested .. target', 'MESH_A bin/../../a.exe\n', /contains \.\./],
    ['a build output', 'MESH_A _build/default/bin/a.exe\n', /build output/],
    ['a target under ocaml/test', 'MESH_A test/a.exe\n', /outside the native cache key/],
    ['a target that is not an executable', 'MESH_A bin/a.ml\n', /does not end with \.exe/],
    ['a glob', 'MESH_A bin/*.exe\n', /character outside/],
    ['a carriage return', 'MESH_A bin/a.exe\r\n', /does not end with \.exe|character outside/],
    ['a duplicate variable', 'MESH_A bin/a.exe\nMESH_A bin/b.exe\n', /:2: variable MESH_A is listed twice/],
    ['a duplicate target', 'MESH_A bin/a.exe\nMESH_B bin/a.exe\n', /:2: target bin\/a\.exe is listed twice/],
  ];
  for (const [label, text, message] of refused) {
    test(`refuses ${label}`, () => {
      withScratch(dir => {
        assert.throws(() => nativeProbeEntries(writeList(dir, text)), message);
      });
    });
  }

  test('refuses a missing list and a usage error', () => {
    withScratch(dir => {
      assert.throws(() => nativeProbeEntries(path.join(dir, 'absent.txt')), /no list at/);
    });
    assert.equal(run([]).status, 2);
    assert.equal(run(['unknown']).status, 2);
    assert.equal(run(['build', '/tmp/x']).status, 2, 'build without a dune command');
  });

  test('the script parses with bash 3.2', {skip: !process.env.MESH_BASH32 && 'MESH_BASH32 is not set'}, () => {
    const bash32 = process.env.MESH_BASH32!;
    const syntax = spawnSync(bash32, ['-n', 'scripts/native-probes.sh'], {cwd: REPO, encoding: 'utf8'});
    assert.equal(syntax.status, 0, syntax.stderr);
    const listed = spawnSync(bash32, ['scripts/native-probes.sh', 'list'], {cwd: REPO, encoding: 'utf8'});
    assert.equal(listed.status, 0, listed.stderr);
    const expected = nativeProbeEntries().map(({variable, target}) => `${variable}\t${target}\n`).join('');
    assert.equal(listed.stdout, expected);
  });
});

// A checkout with an ocaml/ directory and a stub dune that records its arguments and writes each
// requested target as a small program under ocaml/_build/default.
function fakeCheckout(dir: string, listText: string): {repo: string; dune: string; log: string; list: string} {
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'ocaml'), {recursive: true});
  const list = path.join(repo, 'native-probes.txt');
  fs.writeFileSync(list, listText);
  const log = path.join(dir, 'dune.log');
  const dune = path.join(dir, 'dune');
  fs.writeFileSync(dune, `#!/bin/sh
printf '%s|' "$PWD" "$@" >> '${log}'
echo >> '${log}'
[ "$1" = build ] || exit 3
shift
for target in "$@"; do
  out="_build/default/\${target#./}"
  mkdir -p "\${out%/*}"
  printf '#!/bin/sh\\necho %s\\n' "\${target#./}" > "$out"
done
`, {mode: 0o755});
  return {repo, dune, log, list};
}

describe('the build and env commands', () => {
  test('an empty list builds nothing and hands over only the copy of the list', () => {
    withScratch(dir => {
      const {repo, dune, log, list} = fakeCheckout(dir, '# no probe\n');
      const out = path.join(dir, 'out');
      const env = {NATIVE_PROBES_LIST: list};
      const built = run(['build', out, dune], {cwd: repo, env});
      assert.equal(built.status, 0, built.stderr);
      assert.ok(!fs.existsSync(log), 'dune must not run for an empty list (it would build the whole tree)');
      assert.deepEqual(fs.readdirSync(out), ['native-probes.txt']);
      assert.equal(run(['dune-build', dune], {cwd: repo, env}).status, 0);
      assert.ok(!fs.existsSync(log));
      const exported = run(['env', out], {cwd: repo, env});
      assert.equal(exported.status, 0, exported.stderr);
      assert.equal(exported.stdout, '');
    });
  });

  test('builds every target in one dune call and preserves equal basenames in separate variable directories', () => {
    withScratch(dir => {
      const {repo, dune, log, list} = fakeCheckout(dir, 'MESH_ONE_CMD bin/one_main.exe\nMESH_TWO_PROBE launch/args/one_main.exe\n');
      const out = path.join(dir, 'out');
      const env = {NATIVE_PROBES_LIST: list};
      const built = run(['build', out, dune], {cwd: repo, env});
      assert.equal(built.status, 0, built.stderr);
      assert.equal(fs.readFileSync(log, 'utf8'),
        `${fs.realpathSync(path.join(repo, 'ocaml'))}|build|./bin/one_main.exe|./launch/args/one_main.exe|\n`);
      assert.deepEqual(fs.readdirSync(out).sort(), ['MESH_ONE_CMD', 'MESH_TWO_PROBE', 'native-probes.txt']);
      for (const variable of ['MESH_ONE_CMD', 'MESH_TWO_PROBE'])
        assert.deepEqual(fs.readdirSync(path.join(out, variable)), ['one_main.exe']);
      const exported = run(['env', out], {cwd: repo, env});
      assert.equal(exported.status, 0, exported.stderr);
      assert.equal(exported.stdout, `MESH_ONE_CMD=${out}/MESH_ONE_CMD/one_main.exe\nMESH_TWO_PROBE=${out}/MESH_TWO_PROBE/one_main.exe\n`);
      const ran = spawnSync(path.join(out, 'MESH_TWO_PROBE', 'one_main.exe'), {encoding: 'utf8'});
      assert.equal(ran.stdout, 'launch/args/one_main.exe\n');
    });
  });

  test('env makes a probe executable again (artifacts lose the mode) and fails on a missing probe', () => {
    withScratch(dir => {
      const {repo, dune, list} = fakeCheckout(dir, 'MESH_ONE_CMD bin/one_main.exe\n');
      const out = path.join(dir, 'out');
      const env = {NATIVE_PROBES_LIST: list};
      assert.equal(run(['build', out, dune], {cwd: repo, env}).status, 0);
      const probe = path.join(out, 'MESH_ONE_CMD', 'one_main.exe');
      fs.chmodSync(probe, 0o644);
      assert.equal(run(['env', out], {cwd: repo, env}).status, 0);
      fs.accessSync(probe, fs.constants.X_OK);
      fs.rmSync(probe);
      const missing = run(['env', out], {cwd: repo, env});
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /probe MESH_ONE_CMD \(bin\/one_main\.exe\) is missing/);
      assert.equal(missing.stdout, '', 'nothing is exported when a probe is missing');
    });
  });

  test('env refuses an artifact built from another list, and a relative directory', () => {
    withScratch(dir => {
      const {repo, dune, list} = fakeCheckout(dir, 'MESH_ONE_CMD bin/one_main.exe\n');
      const out = path.join(dir, 'out');
      const env = {NATIVE_PROBES_LIST: list};
      assert.equal(run(['build', out, dune], {cwd: repo, env}).status, 0);
      fs.appendFileSync(list, 'MESH_TWO_CMD bin/two_main.exe\n');
      const stale = run(['env', out], {cwd: repo, env});
      assert.equal(stale.status, 1);
      assert.match(stale.stderr, /is not a copy of/);
      assert.match(run(['env', 'out'], {cwd: dir, env}).stderr, /not an absolute directory/);
    });
  });

  test('build fails when dune fails or produces no program', () => {
    withScratch(dir => {
      const {repo, list} = fakeCheckout(dir, 'MESH_ONE_CMD bin/one_main.exe\n');
      const env = {NATIVE_PROBES_LIST: list};
      const failing = path.join(dir, 'failing-dune');
      fs.writeFileSync(failing, '#!/bin/sh\nexit 1\n', {mode: 0o755});
      assert.notEqual(run(['build', path.join(dir, 'out1'), failing], {cwd: repo, env}).status, 0);
      const silent = path.join(dir, 'silent-dune');
      fs.writeFileSync(silent, '#!/bin/sh\nexit 0\n', {mode: 0o755});
      const result = run(['build', path.join(dir, 'out2'), silent], {cwd: repo, env});
      assert.equal(result.status, 1);
      assert.match(result.stderr, /dune built no ocaml\/_build\/default\/bin\/one_main\.exe/);
    });
  });
});

describe('nativeProbe', () => {
  function setup(dir: string): {list: string; repo: string; program: string} {
    const list = writeList(dir, 'MESH_ONE_CMD bin/one_main.exe\n');
    const repo = path.join(dir, 'repo');
    const program = path.join(dir, 'program');
    fs.writeFileSync(program, '#!/bin/sh\n', {mode: 0o755});
    return {list, repo, program};
  }

  test('returns the program the variable names', () => {
    withScratch(dir => {
      const {list, repo, program} = setup(dir);
      assert.equal(nativeProbe('MESH_ONE_CMD', {list, repo, env: {MESH_ONE_CMD: program}}), program);
    });
  });

  test('refuses a variable that is not a plain absolute path of an executable file', () => {
    withScratch(dir => {
      const {list, repo, program} = setup(dir);
      const plain = path.join(dir, 'plain');
      fs.writeFileSync(plain, 'data', {mode: 0o644});
      for (const value of ['program', `${program} --flag`, JSON.stringify([program]), plain, dir, path.join(dir, 'absent')]) {
        assert.throws(() => nativeProbe('MESH_ONE_CMD', {list, repo, env: {MESH_ONE_CMD: value}}),
          /must be the absolute path of an executable file/, value);
      }
    });
  });

  test('falls back to the dune build of the checkout, and fails, never skips, without one', () => {
    withScratch(dir => {
      const {list, repo} = setup(dir);
      assert.throws(() => nativeProbe('MESH_ONE_CMD', {list, repo, env: {}}), /no bin\/one_main\.exe to test: set MESH_ONE_CMD/);
      const built = path.join(repo, 'ocaml', '_build', 'default', 'bin', 'one_main.exe');
      fs.mkdirSync(path.dirname(built), {recursive: true});
      fs.writeFileSync(built, '#!/bin/sh\n', {mode: 0o755});
      assert.equal(nativeProbe('MESH_ONE_CMD', {list, repo, env: {}}), built);
      assert.equal(nativeProbe('MESH_ONE_CMD', {list, repo, env: {MESH_ONE_CMD: ''}}), built, 'empty counts as unset');
    });
  });

  test('refuses a variable that is not listed', () => {
    withScratch(dir => {
      const {list, repo, program} = setup(dir);
      assert.throws(() => nativeProbe('MESH_OTHER_CMD', {list, repo, env: {MESH_OTHER_CMD: program}}), /is not listed in/);
    });
  });

  test('the default list is tests/native-probes.txt', () => {
    assert.equal(NATIVE_PROBES_LIST, path.join(REPO, 'tests', 'native-probes.txt'));
  });
});
