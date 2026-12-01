// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The deterministic Quint/ITF lifecycle checker (tools/check-ptyhost-lifecycle-itf.mjs) forces the
// locked local TypeScript backend and rejects any file left in QUINT_HOME. The checker runs for
// real against a copy of the repository layout whose node_modules/.bin/quint is a recording stub.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'quint-checker-'));
after(() => fs.rmSync(scratch, {recursive: true, force: true}));

const FIXTURE_DIR = 'ocaml/mesh_wire/test';

// A copy of the checker with the model and the checked-in fixture it reads, and a stub quint that
// records its arguments and QUINT_HOME, and writes the checked-in ITF where --out-itf asks.
function layout(name: string, stubBody: string): {dir: string; log: string; run: () => ReturnType<typeof spawnSync>} {
  const dir = path.join(scratch, name);
  fs.mkdirSync(path.join(dir, 'tools'), {recursive: true});
  fs.mkdirSync(path.join(dir, FIXTURE_DIR), {recursive: true});
  fs.mkdirSync(path.join(dir, 'node_modules/.bin'), {recursive: true});
  fs.copyFileSync(path.join(ROOT, 'tools/check-ptyhost-lifecycle-itf.mjs'), path.join(dir, 'tools/check-ptyhost-lifecycle-itf.mjs'));
  for (const file of ['ptyhost_lifecycle.qnt', 'ptyhost_lifecycle.itf.json'])
    fs.copyFileSync(path.join(ROOT, FIXTURE_DIR, file), path.join(dir, FIXTURE_DIR, file));
  const log = path.join(dir, 'calls.log');
  const stub = path.join(dir, 'node_modules/.bin/quint');
  fs.writeFileSync(stub, `#!/bin/sh
printf 'ARGS %s\\n' "$*" >> "${log}"
printf 'HOME %s\\n' "$QUINT_HOME" >> "${log}"
case "$1" in
  --version) echo 0.32.0 ;;
  typecheck) ;;
  run)
    for a in "$@"; do [ "$prev" = "--out-itf" ] && out="$a"; prev="$a"; done
    cp "${dir}/${FIXTURE_DIR}/ptyhost_lifecycle.itf.json" "$(printf '%s' "$out" | sed 's/{seq}/0/')"
    ${stubBody}
    ;;
esac
`, {mode: 0o755});
  return {dir, log, run: () => spawnSync('node', [path.join(dir, 'tools/check-ptyhost-lifecycle-itf.mjs')],
    {cwd: dir, encoding: 'utf8', timeout: 30000})};
}

test('the checker forces the TypeScript backend and an empty private QUINT_HOME', () => {
  const t = layout('ok', ':');
  const result = t.run();
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const calls = fs.readFileSync(t.log, 'utf8').split('\n');
  const runCall = calls.find(line => line.startsWith('ARGS run '));
  assert.ok(runCall, 'quint run was invoked');
  assert.match(runCall, /--backend typescript /);
  const homes = new Set(calls.filter(line => line.startsWith('HOME ')).map(line => line.slice(5)));
  assert.equal(homes.size, 1, 'every invocation shares one QUINT_HOME');
  const [home] = [...homes];
  assert.ok(home.startsWith(path.join(os.tmpdir(), 'mesh-quint-home-')), 'QUINT_HOME is a throwaway directory');
  assert.equal(fs.existsSync(home), false, 'QUINT_HOME is removed afterwards');
});

test('the checker rejects an evaluator provisioned in QUINT_HOME', () => {
  const t = layout('provisioned', 'echo evaluator > "$QUINT_HOME/evaluator"');
  const result = t.run();
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /must not provision an evaluator in QUINT_HOME/);
});
