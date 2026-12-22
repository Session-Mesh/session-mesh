// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {test} from 'node:test';

const config = {version: 1, url: 'https://example.invalid/', bearer: 'test',
  runnerId: 'runner', registrationId: 'registration', socketPath: '/nonexistent/ptyhost.sock',
  localFingerprint: Array(32).fill('00').join(':'),
  certificatePath: '/nonexistent/cert.pem', privateKeyPath: '/nonexistent/key.pem',
  allowedPrivateCidrs: [], allowedSessions: [],
  interactiveV1: true,
  scopedLocalV1: {socketPath: '/nonexistent/extension.sock', clientId: 'lx-test',
    secret: 'A'.repeat(43)},
  pairingV1: {account: 'account', statePath: '/nonexistent/pairing-state.json'}};

async function runCli(mode: '--managed' | '--managed-v1', value: unknown = config, flags: string[] = []): Promise<{code: number | null; stderr: string}> {
  const child = spawn(process.execPath, ['static/vendor/readonly-runner.cjs', mode, ...flags], {
    cwd: new URL('../', import.meta.url), stdio: ['pipe', 'ignore', 'pipe'], detached: true,
    env: {...process.env, MESH_RUNNER_DIAGNOSTIC: '1'},
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  child.stdin.end(JSON.stringify(value) + '\n');
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  try { return await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({code, stderr}));
  }); }
  finally { clearTimeout(timer); }
}

test('managed v1 requires a foreground controlling TTY before network or PTY', async () => {
  const result = await runCli('--managed-v1');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /phase=config code=library_error/);
  assert.doesNotMatch(result.stderr, /certificate|invitation|inventory|observe/);
});

test('legacy managed mode rejects v1 pairing configuration', async () => {
  const result = await runCli('--managed');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /phase=config code=managed_config_invalid/);
});

test('scoped local projection requires a valid dedicated credential before TTY', async () => {
  const invalid = {...config, scopedLocalV1: {...config.scopedLocalV1, secret: 'short'}};
  const result = await runCli('--managed-v1', invalid);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /phase=config code=managed_config_invalid/);
});

test('explicit headless mode rejects interactive and scoped configurations before networking', async () => {
  for (const value of [config, {...config, interactiveV1: false}, {...config, scopedLocalV1: undefined}]) {
    const result = await runCli('--managed-v1', value, ['--headless']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /phase=config code=managed_config_invalid/);
  }
});

test('machine identity and static bearer are mutually exclusive before opening the console', async () => {
  const identity = {origin: 'https://example.invalid:9443', certificatePath: '/machine.crt', privateKeyPath: '/machine.key'};
  for (const value of [{...config, machineIdentityV1: identity}, {...config, bearer: undefined}]) {
    const result = await runCli('--managed-v1', value);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /phase=config code=managed_config_invalid/);
  }
  const valid = await runCli('--managed-v1', {...config, bearer: undefined, machineIdentityV1: identity});
  assert.match(valid.stderr, /phase=config code=library_error/);
});

test('browser renewal is opt-in and requires a foreground machine identity', async () => {
  const machine = {...config, bearer: undefined, browserRenewalV1: true,
    machineIdentityV1: {origin: 'https://example.invalid:9443', certificatePath: '/machine.crt', privateKeyPath: '/machine.key'}};
  for (const value of [{...config, browserRenewalV1: true}, {...machine, browserRenewalV1: 'true'}])
    assert.match((await runCli('--managed-v1', value)).stderr, /phase=config code=managed_config_invalid/);
  assert.match((await runCli('--managed-v1', {...machine, interactiveV1: false, scopedLocalV1: undefined},
    ['--headless'])).stderr, /phase=config code=managed_config_invalid/);
  for (const value of [machine, {...config, browserRenewalV1: false}])
    assert.match((await runCli('--managed-v1', value)).stderr, /phase=config code=library_error/);
});

test('owner control needs a pinned approval and a foreground interactive machine', async () => {
  const grant = {ownerControlV1: 'A'.repeat(43)};
  const machine = {...config, ...grant, bearer: undefined,
    machineIdentityV1: {origin: 'https://example.invalid:9443', certificatePath: '/machine.crt', privateKeyPath: '/machine.key'}};
  const {allowedSessions: _fixed, ...live} = {...machine, ownerSessionsFileV1: '/owner/sessions.json'};
  assert.match((await runCli('--managed-v1', live)).stderr, /phase=config code=library_error/);
  for (const value of [{...machine, ownerSessionsFileV1: live.ownerSessionsFileV1},
    {...live, ownerControlV1: undefined}, {...live, ownerSessionsFileV1: 'relative'},
    {...live, ownerSessionsFileV1: '/tmp/../other'}, {...live, ownerSessionsFileV1: true},
    {...config, ...grant}, {...machine, interactiveV1: false},
    {...machine, ownerWorkspaceV1: 'relative', ownerDocumentsV1: grant.ownerControlV1},
    {...machine, ownerUploadsV1: grant.ownerControlV1},
    {...machine, ownerDocumentsV1: grant.ownerControlV1, ownerUploadsV1: 'B'.repeat(42) + 'A'},
    {...machine, ownerDocumentsV1: true}, {...machine, ownerDocumentsV1: 'B'.repeat(42) + 'A'},
    {...machine, ownerControlV1: undefined, ownerDocumentsV1: grant.ownerControlV1},
    {...machine, scopedLocalV1: undefined}, {...machine, ownerControlV1: true}, {...machine, ownerControlV1: '*'}])
    assert.match((await runCli('--managed-v1', value)).stderr, /phase=config code=managed_config_invalid/);
  assert.match((await runCli('--managed-v1', machine, ['--headless'])).stderr, /phase=config code=managed_config_invalid/);
  assert.match((await runCli('--managed-v1', machine)).stderr, /phase=config code=library_error/);
  assert.match((await runCli('--managed-v1', {...machine, ownerDocumentsV1: grant.ownerControlV1,
    ownerUploadsV1: grant.ownerControlV1})).stderr, /phase=config code=library_error/);
  assert.match((await runCli('--managed-v1', {...machine, ownerWorkspaceV1: '/nonexistent/workspace',
    ownerDocumentsV1: grant.ownerControlV1})).stderr, /phase=config code=library_error/);
  assert.match((await runCli('--managed-v1', {...machine, ownerDocumentsV1: grant.ownerControlV1})).stderr,
    /phase=config code=library_error/);
});
