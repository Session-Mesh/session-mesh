// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// ocaml/websocket/test/run-autobahn.sh judges the report of the run it started: a report left in
// REPORTS_DIR by an earlier run, or a report without any case, fails it. The echo server and wstest
// are replaced through the script's WS_ECHO_EXE and AUTOBAHN_WSTEST.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const SCRIPT = path.resolve(import.meta.dirname, '../ocaml/websocket/test/run-autobahn.sh');

const passing = JSON.stringify({mesh_websocket: {'1.1.1': {behavior: 'OK', behaviorClose: 'OK'}}});

function run(wstest: string, stale?: string): number | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autobahn-runner-'));
  try {
    const echo = path.join(dir, 'echo.sh');
    fs.writeFileSync(echo, '#!/bin/sh\necho listening\nexec sleep 30\n', {mode: 0o755});
    const reports = path.join(dir, 'reports');
    fs.mkdirSync(reports);
    if (stale !== undefined) fs.writeFileSync(path.join(reports, 'index.json'), stale);
    const r = spawnSync('bash', [SCRIPT, reports], {
      env: {...process.env, WS_ECHO_EXE: echo, AUTOBAHN_WSTEST: wstest},
      encoding: 'utf8', timeout: 60_000,
    });
    return r.status;
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

test('a passing report written by the run passes', () => {
  assert.equal(run(`printf '%s' '${passing}' > "$REPORTS/index.json"`), 0);
});

test('a passing report left by an earlier run fails', () => {
  assert.notEqual(run('true', passing), 0);
});

test('a report without cases fails', () => {
  assert.notEqual(run(`printf '%s' '{"mesh_websocket": {}}' > "$REPORTS/index.json"`), 0);
  assert.notEqual(run(`printf '%s' '{}' > "$REPORTS/index.json"`), 0);
});
