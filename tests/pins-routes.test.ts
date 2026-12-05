// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startPinsMesh} from './helpers/pins-mesh.ts';
import {http} from './web-front-production-lib.ts';

test('native shared pins require a browser session, serialize per-pin updates and survive restart', async t => {
  const mesh = await startPinsMesh();
  t.after(mesh.stop);
  const call = (body?: unknown, auth = 'cookie-origin') => mesh.side.send(http(
    body ? 'POST' : 'GET', '/api/pins', mesh.token, auth, JSON.stringify(body)));
  const a = {agent: 'pi', id: 'pi-session-1', label: 'first', guessed: true};
  const b = {agent: 'codex', id: 'codex-session-2', label: 'second'};
  assert.equal((await call(undefined, 'bearer')).status, 401);
  assert.equal((await fetch(mesh.base + '/api/pins', {redirect: 'manual'})).status, 401);
  assert.equal((await call({op: 'pin', pin: a}, 'cx1')).status, 401);
  for (const invalid of [{...a, agent: 'shell'}, {...a, id: '--bad-id'}, {...a, cwd: '/private'}])
    assert.equal((await call({op: 'pin', pin: invalid})).status, 400);
  const results = await Promise.all([a, b].map(pin => call({op: 'pin', pin})));
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  await mesh.side.stopServer();
  await mesh.side.startServer();
  assert.deepEqual(JSON.parse((await call()).body).pins.sort((x: typeof a, y: typeof a) => x.id.localeCompare(y.id)), [b, a]);
  assert.deepEqual(JSON.parse((await call({op: 'unpin', agent: a.agent, id: a.id})).body).pins, [b]);
  assert.deepEqual(JSON.parse((await call({op: 'rename', pin: {...a, label: 'late rename'}})).body).pins, [b]);
});
