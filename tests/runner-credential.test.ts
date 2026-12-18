// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {idleLease, machineIdentity, parseLease} from '../backend/readonly-runner/runner-credential.ts';

test('machine identity uses a separate HTTPS authority on the coordinator host', () => {
  const base = new URL('https://example.invalid');
  const identity = {origin: 'https://example.invalid:9443', certificatePath: '/cert', privateKeyPath: '/key'};
  assert.deepEqual(machineIdentity(identity, base), identity);
  for (const origin of [base.origin, 'http://example.invalid:9443', 'https://other.invalid:9443',
    identity.origin + '/redirect', identity.origin + '?query', 'https://user@example.invalid:9443'])
    assert.throws(() => machineIdentity({...identity, origin}, base));
  assert.throws(() => machineIdentity({...identity, privateKeyPath: 'relative'}, base));
  assert.throws(() => machineIdentity({...identity, subject: 'other'}, base));
});

test('accept only a bounded five minute credential', () => {
  const reply = {token_type: 'Bearer', access_token: 'synthetic.test', expires_in: 300};
  assert.equal(parseLease(JSON.stringify(reply)), reply.access_token);
  for (const patch of [{expires_in: 3600}, {token_type: 'Basic'}, {access_token: ''},
    {access_token: 'bad\nvalue'}, {access_token: 'a'.repeat(4097)}, {extra: 1}])
    assert.throws(() => parseLease(JSON.stringify({...reply, ...patch})));
});

test('idle polling renews once after four minutes and preserves a selected snapshot', async () => {
  let now = 0, calls = 0;
  const get = idleLease(async () => ++calls, () => now);
  const selected = await get();
  now = 239999;
  assert.equal(await get(), 1);
  now++;
  assert.deepEqual(await Promise.all([get(), get()]), [2, 2]);
  assert.equal(selected, 1);
  assert.equal(calls, 2);
});

test('uncertain issuance is never retried even after expiration', async () => {
  let now = 0, calls = 0;
  const get = idleLease(async () => { calls++; throw new Error('interrupted'); }, () => now);
  await assert.rejects(get());
  now += 600000;
  await assert.rejects(get());
  assert.equal(calls, 1);
});

test('machine credentials use authenticated loopback TLS and stop after failed issuance', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'runner-mtls-'));
  try {
    writeFileSync(join(cwd, 'test.cnf'), [
      '[req]', 'distinguished_name=dn', 'x509_extensions=ext', '[dn]', '[ext]',
      'subjectAltName=IP:127.0.0.1', 'basicConstraints=CA:TRUE',
    ].join('\n') + '\n');
    for (const name of ['issuer', 'machine', 'transport']) {
      execFileSync('openssl', ['req', '-config', 'test.cnf', '-x509', '-newkey', 'rsa:2048',
        '-nodes', '-days', '1', '-subj', '/CN=' + name, '-keyout', name + '.key', '-out', name + '.pem'],
      {cwd, stdio: 'ignore'});
      chmodSync(join(cwd, name + '.key'), 0o600);
    }
    // Node loads the trust roots at startup. Limit the extra test root to this child.
    execFileSync(process.execPath, ['--experimental-strip-types',
      fileURLToPath(new URL('./runner-credential-loopback.ts', import.meta.url))], {
      cwd, timeout: 30000, env: {NODE_EXTRA_CA_CERTS: join(cwd, 'issuer.pem')},
    });
  } finally { rmSync(cwd, {recursive: true, force: true}); }
});
