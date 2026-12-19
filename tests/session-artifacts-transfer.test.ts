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

test('a failed organization lookup remains pending and is restored after repair', {timeout: 45000}, async () => {
  let launched = false, lists = 0, failed = false;
  await withLab(async lab => {
    const first = await lab.post({names: ['alpha']});
    assert.equal(first.status, 503, first.text);
    assert.equal(failed, true);
    assert.equal(lab.snapshotLost().find(row => row.name === 'alpha')?.restoring?.ordinary_org_state, 'pending');
    fs.writeFileSync(path.join(lab.mesh.confDir, store), contents, {mode: 0o600});
    const retry = await lab.post({names: ['alpha']});
    assert.equal(retry.json.results.alpha.ok, true, retry.text);
    const listed = await lab.sessionsJson();
    const row = listed.json.mesh.find((s: {name: string}) => s.name === 'alpha');
    assert.equal(row.label, 'Original');
    assert.equal(row.folder, 'First');
  }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare(_home, conf) {
    fs.writeFileSync(path.join(conf, store), '{damaged', {mode: 0o600});
    fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First'], sessions: {}, order: []}));
  }, intercept(request) {
    if (request.op === 'new') launched = true;
    if (request.op === 'list' && launched && ++lists === 3 && !failed) {
      failed = true;
      return {rawReply: '{not json'};
    }
  }});
});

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
          assert.equal(first?.ok, false);
          assert.equal(first?.code, 'completion-failed');
          assert.equal(first?.phase, 'created');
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

test('a pending artifact repair does not overwrite later organization edits', {timeout: 45000}, async () => {
  await withLab(async lab => {
    const first = await lab.post({names: ['alpha']});
    assert.equal(first.json.results.alpha.code, 'completion-failed', first.text);
    const organize = async (op: object) => {
      const response = await fetch(`${lab.mesh.base}/api/organize`, {method: 'POST',
        headers: {Authorization: `Bearer ${lab.mesh.token()}`, Origin: lab.mesh.base, 'Content-Type': 'application/json'},
        body: JSON.stringify(op)});
      assert.equal(response.status, 200, await response.text());
    };
    await organize({op: 'rename', id: 'alpha', label: 'Updated'});
    await organize({op: 'move', id: 'alpha', folder: 'Second'});
    fs.writeFileSync(path.join(lab.mesh.confDir, store), contents, {mode: 0o600});
    const retry = await lab.post({names: ['alpha']});
    assert.equal(retry.json.results.alpha.ok, true, retry.text);
    const listed = await lab.sessionsJson();
    const row = listed.json.mesh.find((s: {name: string}) => s.name === 'alpha');
    assert.equal(row.label, 'Updated');
    assert.equal(row.folder, 'Second');
  }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare(_home, conf) {
    fs.writeFileSync(path.join(conf, store), '{damaged', {mode: 0o600});
    fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First', 'Second'], sessions: {}, order: []}));
  }});
});

test('a pending artifact repair retains restored organization without edits', {timeout: 45000}, async () => {
  await withLab(async lab => {
    const first = await lab.post({names: ['alpha']});
    assert.equal(first.json.results.alpha.code, 'completion-failed', first.text);
    fs.writeFileSync(path.join(lab.mesh.confDir, store), contents, {mode: 0o600});
    const retry = await lab.post({names: ['alpha']});
    assert.equal(retry.json.results.alpha.ok, true, retry.text);
    const listed = await lab.sessionsJson();
    const row = listed.json.mesh.find((s: {name: string}) => s.name === 'alpha');
    assert.equal(row.label, 'Original');
    assert.equal(row.folder, 'First');
  }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare(_home, conf) {
    fs.writeFileSync(path.join(conf, store), '{damaged', {mode: 0o600});
    fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First'], sessions: {}, order: []}));
  }});
});

for (const oldEntry of [false, true]) test(`a pending organization is applied when the destination is untouched${oldEntry ? ' despite an older incarnation row' : ''}`, {timeout: 45000}, async () => {
  await withLab(async lab => {
    const first = await lab.post({names: ['alpha']});
    assert.equal(first.json.results.alpha.code, 'completion-failed', first.text);
    // Model an interruption after binding and before the organization attempt.
    for (const file of ['sessions-snapshot.json', 'sessions-ordinary-intents.json']) {
      const location = path.join(lab.mesh.confDir, file);
      const data = JSON.parse(fs.readFileSync(location, 'utf8'));
      const rows = Array.isArray(data) ? data : data.lost;
      rows.find((row: {name: string}) => row.name === 'alpha').restoring.ordinary_org_state = 'pending';
      fs.writeFileSync(location, JSON.stringify(data));
    }
    const sessions = oldEntry ? {alpha: {created: ALPHA_CREATED, label: 'Old', folder: null}} : {};
    fs.writeFileSync(path.join(lab.mesh.confDir, 'mesh.json'), JSON.stringify({folders: ['First'], sessions, order: []}));
    fs.writeFileSync(path.join(lab.mesh.confDir, store), contents, {mode: 0o600});
    const retry = await lab.post({names: ['alpha']});
    assert.equal(retry.json.results.alpha.ok, true, retry.text);
    const listed = await lab.sessionsJson();
    const row = listed.json.mesh.find((s: {name: string}) => s.name === 'alpha');
    assert.equal(row.label, 'Original');
    assert.equal(row.folder, 'First');
  }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare(_home, conf) {
    fs.writeFileSync(path.join(conf, store), '{damaged', {mode: 0o600});
    fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First'], sessions: {}, order: []}));
  }});
});

test('an older guarded intent restores untouched organization after artifact repair', {timeout: 45000}, async () => {
  await withLab(async lab => {
    const first = await lab.exact(lab.offers.alpha);
    assert.equal(first.json.code, 'completion-failed', first.text);
    for (const file of ['sessions-snapshot.json', 'sessions-ordinary-intents.json']) {
      const location = path.join(lab.mesh.confDir, file);
      const data = JSON.parse(fs.readFileSync(location, 'utf8'));
      const rows = Array.isArray(data) ? data : data.lost;
      delete rows.find((row: {name: string}) => row.name === 'alpha').restoring.ordinary_org_state;
      fs.writeFileSync(location, JSON.stringify(Array.isArray(data) ? [] : data));
    }
    fs.writeFileSync(path.join(lab.mesh.confDir, 'mesh.json'), JSON.stringify({folders: ['First'], sessions: {}, order: []}));
    fs.writeFileSync(path.join(lab.mesh.confDir, store), contents, {mode: 0o600});
    const retry = await lab.exact(lab.offers.alpha);
    assert.equal(retry.json.ok, true, retry.text);
    const listed = await lab.sessionsJson();
    const row = listed.json.mesh.find((s: {name: string}) => s.name === 'alpha');
    assert.equal(row.label, 'Original');
    assert.equal(row.folder, 'First');
  }, {alphaExtra: {org: {label: 'Original', folder: 'First', rank: 0}}, prepare(_home, conf) {
    fs.writeFileSync(path.join(conf, store), '{damaged', {mode: 0o600});
    fs.writeFileSync(path.join(conf, 'mesh.json'), JSON.stringify({folders: ['First'], sessions: {}, order: []}));
  }});
});

test('ordinary restore retries a shell fallback and retains its reason', {timeout: 45000}, async () => {
  await withLab(async lab => {
    const first = await lab.post({names: ['alpha']});
    assert.equal(first.json.results.alpha.code, 'completion-failed', first.text);
    const retained = lab.snapshotLost().find(row => row.name === source.name);
    assert.equal(retained?.restoring?.ordinary_resumed, false);
    assert.equal(retained?.restoring?.ordinary_reason, 'contested');
    const running = await lab.listed();
    fs.writeFileSync(path.join(lab.mesh.confDir, store), contents);
    const next = await lab.post({names: ['alpha']});
    assert.equal(next.json.results.alpha.ok, true, next.text);
    assert.equal(next.json.results.alpha.resumed, false);
    assert.match(next.json.results.alpha.note, /Conversation claimed by another session/);
    assert.deepEqual((await lab.listed()).map(row => [row.name, row.created]), running.map(row => [row.name, row.created]));
    assert.equal(lab.snapshotLost().some(row => row.name === source.name), false);
  }, {
    identities: [{
      session: {...source, nonce: null}, agent: 'claude', id: null, source: 'observed',
      evidence: 'observed:pid_metadata', agent_started: null, observed_at: Date.now() / 1000,
      generation: 1, state: 'contested', holds_open: false,
    }],
    prepare(_home, conf) {
      fs.writeFileSync(path.join(conf, store), '{damaged', {mode: 0o600});
    },
  });
});
