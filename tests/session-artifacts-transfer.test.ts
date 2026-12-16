// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {ALPHA_CREATED, BRAVO_CREATED, withLab} from './restore-exact-lib.ts';

const source = {name: 'alpha', created: ALPHA_CREATED};
const reference = {
  connector: 'notes', id: 'restore-fixture', kind: 'note', title: 'Restore fixture',
  url: 'https://example.invalid/s/fixture', availability: 'observed-present', created_at: 1, updated_at: 1,
};
const store = 'session-artifacts.json';
const contents = JSON.stringify({version: 1, sessions: [{session: source, references: [reference]}]});

for (const mode of ['ordinary', 'exact']) {
  for (const damaged of [false, true]) {
    test(`${mode} restore ${damaged ? 'retries the same incarnation after a storage failure' : 'moves references on the first attempt'}`, {timeout: 45000}, async () => {
      await withLab(async lab => {
        const restore = async () => mode === 'exact' ? (await lab.exact(lab.offers.alpha)).json
          : (await lab.post({names: ['alpha']})).json?.results?.alpha;
        const file = path.join(lab.mesh.confDir, store);
        const first = await restore();
        const live = (await lab.listed()).find(row => row.name === source.name);
        assert.ok(live);
        assert.notEqual(live.created, source.created);
        if (damaged) {
          assert.notEqual(first?.ok, true);
          const retained = lab.snapshotLost().find(row => row.name === source.name);
          assert.ok(retained?.restoring?.nonce);
          assert.notEqual(retained.restoring.artifacts_empty_confirmed, true);
          assert.equal(retained?.restoring?.created, live.created);
          if (mode === 'exact') {
            fs.rmSync(file);
            fs.rmSync(file + '.lock', {force: true});
            assert.equal((await restore())?.code, 'completion-failed',
              'a bound nonempty or unknown restore still requires proof if both files disappear');
          }
          fs.writeFileSync(file, contents, {mode: 0o600});
          const second = await restore();
          assert.equal(second?.ok, true, JSON.stringify(second));
          assert.deepEqual((await lab.listed()).map(row => [row.name, row.created]), [[live.name, live.created]]);
        } else {
          assert.equal(first?.ok, true, JSON.stringify(first));
        }
        assert.equal(lab.snapshotLost().some(row => row.name === source.name), false);
        const migrated = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.deepEqual(migrated.sessions, [{
          restored_from: source, session: {name: live.name, created: live.created}, references: [reference],
        }]);
      }, {prepare(_home, conf) {
        fs.writeFileSync(path.join(conf, store), damaged ? '{damaged' : contents, {mode: 0o600});
      }});
    });
  }
}


test('a pending artifact transfer does not stop the next ordinary restore in a batch', {timeout: 45000}, async () => {
  const withBothReferences = JSON.stringify({
    version: 1,
    sessions: [
      {session: source, references: [reference]},
      {session: {name: 'bravo', created: BRAVO_CREATED}, references: [{...reference, id: 'bravo-ref'}]},
    ],
  });
  let file = '';
  await withLab(async lab => {
    const response = await lab.post({names: ['alpha', 'bravo']});
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.results.alpha.code, 'completion-failed');
    assert.equal(response.json.results.alpha.id, 'alpha');
    assert.equal(response.json.results.bravo.ok, true);
    assert.deepEqual(lab.snapshotLost().map(entry => entry.name), ['alpha']);
    assert.deepEqual((await lab.listed()).map(row => row.name).sort(), ['alpha', 'bravo']);
  }, {
    prepare(_home, conf) {
      file = path.join(conf, store);
      fs.writeFileSync(file, withBothReferences, {mode: 0o600});
    },
    intercept(request) {
      if (request.op !== 'new') return;
      if (request.name === 'alpha') fs.writeFileSync(file, '{damaged');
      if (request.name === 'bravo') fs.writeFileSync(file, withBothReferences);
    },
  });
});

test('a valid catalogue for another session does not delay an ordinary restore', {timeout: 45000}, async () => {
  await withLab(async lab => {
    const response = await lab.post({names: ['bravo']});
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.results.bravo.ok, true, response.text);
    assert.equal(lab.snapshotLost().some(row => row.name === 'bravo'), false);
    assert.equal(fs.readFileSync(path.join(lab.mesh.confDir, store), 'utf8'), contents);
  }, {prepare(_home, conf) {
    fs.writeFileSync(path.join(conf, store), contents, {mode: 0o600});
  }});
});
