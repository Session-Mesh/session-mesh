// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The native test probes of tests/native-probes.txt (docs/development.md, "Native test probes"):
// nativeProbe('MESH_X_CMD') is the absolute path of the program a Node test runs. The variable,
// when set, must name an executable file (the CI sets it to the program the native job built);
// unset, the program is taken from the dune build of this checkout
// (ocaml/_build/default/<target>, built by scripts/test-local.sh or
// `bash scripts/native-probes.sh dune-build opam exec -- dune`). A missing program throws: the
// test fails, it is never skipped. A variable that is not in the list throws too, so a test cannot
// depend on a program the CI does not build. The list is parsed by scripts/native-probes.sh only.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const REPO = path.resolve(import.meta.dirname, '..');
export const NATIVE_PROBES_LIST = path.join(REPO, 'tests', 'native-probes.txt');
const SCRIPT = path.join(REPO, 'scripts', 'native-probes.sh');

export type NativeProbeEntry = {variable: string; target: string};

/** The entries of a probe list, parsed by scripts/native-probes.sh; throws with its message on an invalid list. */
export function nativeProbeEntries(list: string = NATIVE_PROBES_LIST): NativeProbeEntry[] {
  const result = spawnSync('bash', [SCRIPT, 'list', list], {cwd: REPO, encoding: 'utf8'});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `native-probes.sh list exited ${result.status}`);
  return result.stdout.split('\n').filter(line => line !== '').map(line => {
    const [variable, target, ...rest] = line.split('\t');
    if (!variable || !target || rest.length > 0) throw new Error(`unexpected native-probes.sh output line ${JSON.stringify(line)}`);
    return {variable, target};
  });
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export type NativeProbeOptions = {env?: NodeJS.ProcessEnv; list?: string; repo?: string};

/** The absolute path of the listed probe `variable`; throws when it is unlisted or its program is missing. */
export function nativeProbe(variable: string, options: NativeProbeOptions = {}): string {
  const {env = process.env, list = NATIVE_PROBES_LIST, repo = REPO} = options;
  const entry = nativeProbeEntries(list).find(item => item.variable === variable);
  if (!entry) {
    throw new Error(`${variable} is not listed in ${path.relative(REPO, list) || list}: add "${variable} <dune target>" `
      + 'there so that the CI builds the program (docs/development.md, "Native test probes")');
  }
  const configured = env[variable] ?? '';
  if (configured) {
    if (!path.isAbsolute(configured) || !isExecutableFile(configured)) {
      throw new Error(`${variable} must be the absolute path of an executable file (no arguments, no quoting); `
        + `got ${JSON.stringify(configured)}`);
    }
    return configured;
  }
  const built = path.join(repo, 'ocaml', '_build', 'default', entry.target);
  if (isExecutableFile(built)) return built;
  throw new Error(`no ${entry.target} to test: set ${variable} to the absolute path of the program, or build it `
    + '(bash scripts/native-probes.sh dune-build opam exec -- dune, or scripts/test-local.sh)');
}
