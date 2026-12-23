// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {startPinsMesh} from './helpers/pins-mesh.ts';
import {http} from './web-front-production-lib.ts';

test('workspace definitions require the owner browser, serialize updates and survive restart', async t => {
  const mesh = await startPinsMesh();
  t.after(mesh.stop);
  const call = (body?: unknown, auth = 'cookie-origin', instance = mesh) => instance.side.send(http(
    body ? 'POST' : 'GET', '/api/workspaces', instance.token, auth, JSON.stringify(body)));
  const override = {session: {name: 'planning', created: 1712345678.1234567}, linked: true};
  const profile = {id: 'alpha', title: 'Release', theme: 'default', account: 'work', logo: 'data:image/png;base64,AAAA',
    sizeTakeover: 'manual', work: {kind: 'product', id: 'release'}, overrides: [override]};
  const initial = {revision: 0, profiles: []};
  const save = {...initial, profiles: [profile]};
  assert.equal((await fetch(mesh.base + '/api/workspaces', {redirect: 'manual'})).status, 401);
  assert.equal((await call(undefined, 'bearer')).status, 401);
  assert.equal((await call(save, 'cx1')).status, 401);
  assert.deepEqual(JSON.parse((await call()).body), initial);
  for (const invalid of [{...save, active: 'alpha'}, {...save, profiles: [profile, profile]},
    ...['\u00a0', '\ufeff', ...Array.from({length:11}, (_, i) => String.fromCodePoint(0x2000 + i))]
      .map(title => ({...save, profiles:[{...profile, title}]})),
    ...[{logo: 'https://example.test/a'}, {logo: 'data:image/svg+xml;base64,AAAA'}, {token: 'x'}, {machineId: 'mixed'},
      {work: {kind: 'project', id: 'release'}}, {sizeTakeover: 'large'}, {overrides: [override, override]},
      {overrides: [{session: {name: 'planning'}, linked: false}]}].map(patch => ({...save, profiles: [{...profile, ...patch}]}))])
    assert.equal((await call(invalid)).status, 400);
  const results = await Promise.all([save, {...save, profiles: [{...profile, title: 'Peer'}]}].map(data => call(data)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const committed = JSON.parse(results.find(r => r.status === 200)!.body);
  assert.equal(committed.revision, 1);
  assert.deepEqual(committed.profiles[0].overrides, [override]);
  const file = path.join(mesh.side.where.confDir, 'workspaces.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await mesh.side.stopServer();
  await mesh.side.startServer();
  assert.deepEqual(JSON.parse((await call()).body), committed);
  const other = await startPinsMesh();
  t.after(other.stop);
  assert.deepEqual(JSON.parse((await call(undefined, 'cookie-origin', other)).body), initial);
  fs.writeFileSync(file, '{"revision":1}');
  assert.equal((await call()).status, 503);
  assert.equal((await call(save)).status, 503);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"revision":1}');
});
