// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {test} from 'node:test';
import {infoUrl, sessionInfoFixture} from './session-info-lib.ts';
import {request, waitFor} from './ptyhost-wire-lib.ts';

test('native session Info uses the owner cookie and the exact live incarnation', {timeout: 30_000}, async () => {
  const fixture = await sessionInfoFixture();
  const {side, origin, token, first, second, flag, nonce} = fixture;
  try {
    const sessionUrl = infoUrl('info-first', first);
    const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
    const key = crypto.createHmac('sha256', token).update('session-mesh/session-token/v1').digest();
    const mac = crypto.createHmac('sha256', key).update(`ms1\0info-first\0${nonce}`).digest('hex');
    const get = (url: string, headers = {Cookie: `mesh_auth=${cookie}`}) => fetch(origin + url, {headers});
    for (const headers of [{}, {Authorization: `Bearer ${token}`},
      {Authorization: `MeshSession ms1.info-first.${nonce}.${mac}`},
      {Cookie: `mesh_auth=${cookie}`, Authorization: `Bearer ${token}`}]) {
      assert.equal((await fetch(origin + sessionUrl, {headers})).status, 401);
    }
    const success = await get(sessionUrl);
    assert.equal(success.status, 200);
    assert.equal(success.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await success.json(), {rows: [
      {label: 'Guide <info-first>', url: 'https://docs.example.test/guide/info-first',
        tooltip: '<img src=broken onerror=alert(1)>'},
      {label: 'Reference', url: 'https://docs.example.test/reference/info-first'},
    ]});
    const inventory = await get('/api/sessions');
    assert.equal(inventory.status, 200);
    assert.doesNotMatch(await inventory.text(), /docs\.example\.test|Guide <info-first>/);
    const secondRows = await (await get(infoUrl('info-second', second))).json();
    assert.equal(secondRows.rows[0].label, 'Guide <info-second>');
    for (const [name, options] of [
      ['info-shell', {agent: null}], ['info-notice', {agent: 'opencode', notice: 'opencode-unsupported'}],
    ] as const) {
      const created = await fixture.launch(name, options);
      const response = await get(infoUrl(name, created));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).rows[0].label, `Guide <${name}>`);
    }
    for (const path of ['/api/session-info', sessionUrl + '&created=1',
      sessionUrl + '&host=remote', '/api/session-info?session=info-first&created=NaN',
      infoUrl('invalid/name', first)]) {
      const bad = await get(path);
      assert.equal(bad.status, 400, path);
      assert.equal(bad.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await get(infoUrl('absent', first))).status, 404);
    assert.equal((await get(infoUrl('info-first', first + 1))).status, 409);
    const view = await get('/view' + sessionUrl);
    assert.notEqual(view.status, 200);

    const pause = flag + '.pause';
    fs.writeFileSync(pause, '');
    const inFlight = get(sessionUrl);
    let reused;
    try {
      await waitFor('provider read before publication', 4000, () => fs.existsSync(flag + '.reading'));
      const stopped = await request(side.socket, {op: 'kill', name: 'info-first'}) as {ok: boolean};
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      await waitFor('original incarnation has left the PTY list', 3000, async () => {
        const rows = await request(side.socket, {op: 'list'}) as {name: string}[];
        return rows.every(row => row.name !== 'info-first');
      });
      reused = await fixture.launch('info-first');
    } finally { fs.unlinkSync(pause); }
    assert.equal((await inFlight).status, 409);
    assert.notEqual(reused, first);
    assert.equal((await get(sessionUrl)).status, 409);
    fs.unlinkSync(flag);
    const revoked = await get(infoUrl('info-first', reused));
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), {rows: []});
  } finally { await fixture.close(); }
});

test('the native owner route is present with an empty provider registry', {timeout: 30_000}, async () => {
  const fixture = await sessionInfoFixture(false);
  try {
    const cookie = crypto.createHmac('sha256', fixture.token).update('session-mesh').digest('hex');
    const response = await fetch(fixture.origin + infoUrl('info-first', fixture.first),
      {headers: {Cookie: `mesh_auth=${cookie}`}});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {rows: []});
  } finally { await fixture.close(); }
});
