// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const LAUNCHER = path.join(ROOT, 'tools/managed-runner-launch.mjs');
const BEARER = 'capability-value-that-must-not-be-logged';

test('managed launch obtains capability on fd 3 and sends one bounded config line to --managed', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mesh-managed-launch-'));
  try {
    const configPath = path.join(dir, 'config.json');
    const providerPath = path.join(dir, 'provider.mjs');
    const runnerPath = path.join(dir, 'runner.mjs');
    const observedPath = path.join(dir, 'observed.json');
    writeFileSync(providerPath, `#!/usr/bin/env node\nimport {writeSync} from 'node:fs';\nprocess.stderr.write('must be suppressed');\nwriteSync(3, '${BEARER}\\n');\n`);
    writeFileSync(runnerPath, `#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs';\nlet data=''; for await (const chunk of process.stdin) data += chunk; writeFileSync(process.env.OBSERVED, data);\n`);
    chmodSync(providerPath, 0o755);
    chmodSync(runnerPath, 0o755);
    const input = {
      url: 'https://coord.example', runnerId: 'runner_1', registrationId: 'registration_1',
      name: 'fixed-session', created: 123.5, socketPath: '/run/mesh/ptyhost.sock',
      certificatePath: '/etc/mesh/runner.pem', privateKeyPath: '/etc/mesh/runner-key.pem',
      localFingerprint: Array(32).fill('aa').join(':'), allowedPrivateCidrs: [],
      allowedSessions: [{name: 'fixed-session', created: 123.5}, {name: 'other', created: 456}],
    };
    writeFileSync(configPath, `${JSON.stringify(input)}\n`);
    const result = spawnSync(process.execPath, [LAUNCHER, '--runner', runnerPath, '--provider', providerPath], {
      input: readFileSync(configPath), encoding: 'utf8', env: {...process.env, OBSERVED: observedPath},
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes(BEARER), false);
    assert.equal(result.stderr.includes(BEARER), false);
    const delivered = readFileSync(observedPath, 'utf8');
    assert.equal(delivered.endsWith('\n'), true);
    assert.equal(delivered.indexOf('\n'), delivered.length - 1);
    const managed = JSON.parse(delivered);
    assert.equal(managed.bearer, BEARER);
    assert.equal(managed.name, 'fixed-session');
    assert.equal(managed.created, 123.5);
    assert.deepEqual(managed.allowedSessions, input.allowedSessions);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('managed launch rejects unbounded or malformed registration scope before issuing a capability', () => {
  const result = spawnSync(process.execPath, [LAUNCHER, '--runner', '/bin/true', '--provider', '/bin/false'], {
    input: `${JSON.stringify({url: 'https://coord.example'})}\n`, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /launch_failed/);
});

test('managed runner user unit never automatically replays an uncertain mutation', () => {
  const unit = readFileSync(path.join(ROOT, 'systemd/session-mesh-managed-runner.service.in'), 'utf8');
  assert.match(unit, /^Restart=no$/m);
  assert.match(unit, /^StandardInput=file:%h\/\.config\/session-mesh\/managed-runner\.json$/m);
});
