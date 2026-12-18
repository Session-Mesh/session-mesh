// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync, readFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {resolve} from 'node:path';
import type {TLSSocket} from 'node:tls';
import {idleLease, issueCredential, machineIdentity} from '../backend/readonly-runner/runner-credential.ts';

const machine = readFileSync('machine.pem');
const transport = new X509Certificate(readFileSync('transport.pem'));
let requests = 0;
let reply = 'success';
const server = createServer({
  cert: readFileSync('issuer.pem'), key: readFileSync('issuer.key'), ca: machine,
  requestCert: true, rejectUnauthorized: true,
}, async (req, res) => {
  const peer = req.socket as TLSSocket;
  assert.ok(peer.authorized);
  assert.equal(peer.getPeerCertificate().fingerprint256, new X509Certificate(machine).fingerprint256);
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/runner-auth/v1/credential');
  let body = '';
  for await (const chunk of req) body += chunk;
  assert.equal(body, '{}');
  requests++;
  if (reply === 'lost') return res.destroy();
  res.writeHead(reply === 'cooldown' ? 429 : 200, {
    'Content-Type': reply === 'text' ? 'text/plain' : 'application/json',
    'Cache-Control': reply === 'cached' ? 'public' : 'no-store',
  });
  res.end(JSON.stringify({token_type: 'Bearer', access_token: 'fixture.' + requests, expires_in: 300}));
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const identity = machineIdentity({origin: 'https://127.0.0.1:' + addr.port,
    certificatePath: resolve('machine.pem'), privateKeyPath: resolve('machine.key')},
  new URL('https://127.0.0.1'));
  const issue = () => issueCredential(identity, transport);
  const refused = /runner_credential_unavailable/;
  await assert.rejects(issueCredential({...identity, privateKeyPath: resolve('issuer.key')}, transport), refused);
  await assert.rejects(issueCredential(identity, new X509Certificate(machine)), refused);
  chmodSync(identity.privateKeyPath, 0o640);
  await assert.rejects(issue(), refused);
  chmodSync(identity.privateKeyPath, 0o600);
  assert.equal(requests, 0);

  let now = 0;
  const get = idleLease(issue, () => now);
  assert.equal(await get(), 'fixture.1');
  now = 239999;
  assert.equal(await get(), 'fixture.1');
  now++;
  assert.deepEqual(await Promise.all([get(), get()]), ['fixture.2', 'fixture.2']);
  assert.equal(requests, 2);
  reply = 'lost';
  now += 240000;
  await assert.rejects(get(), refused);
  now += 600000;
  await assert.rejects(get(), refused);
  assert.equal(requests, 3, 'a lost renewal response cannot trigger another request');
  for (reply of ['cached', 'text', 'cooldown']) await assert.rejects(issue(), refused);
  assert.equal(requests, 6);
} finally {
  server.close();
  await once(server, 'close');
}
