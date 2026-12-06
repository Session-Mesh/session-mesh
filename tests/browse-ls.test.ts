// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The file tree listing POST /api/ls on mesh-web (SECURITY.md, "Viewing documents"): directories first, then
// files, case-insensitively by name; a relative path resolves against the given bases; paths outside the
// roots and protected directories are 403; a session token cannot list (401); malformed bodies are 400.
// Also the ?source=1 view of a rendered type: the code viewer instead of the rendered page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {type Mesh, startMesh} from './mesh-server-lib.ts';

let mesh: Mesh;
let home: string;

before(async () => { mesh = await startMesh('browse-ls-'); home = fs.realpathSync(mesh.home); });
after(async () => { await mesh?.stop(); });

const bearer = (): Record<string, string> => ({Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json'});
const ls = (body: unknown, headers = bearer()): Promise<Response> =>
  fetch(`${mesh.base}/api/ls`, {method: 'POST', body: JSON.stringify(body), headers});

describe('POST /api/ls', () => {
  test('lists a directory, directories first, then files by name', async () => {
    const dir = path.join(home, 'listing');
    fs.mkdirSync(path.join(dir, 'a'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'b.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'C.md'), 'x');
    const response = await ls({path: dir});
    assert.equal(response.status, 200);
    const data = await response.json() as {path: string; entries: {name: string; dir: boolean}[]};
    assert.deepEqual(data.entries.map(e => [e.name, e.dir]), [['a', true], ['b.txt', false], ['C.md', false]]);
    assert.equal(data.path, dir);
  });

  test('a relative path resolves against a base', async () => {
    fs.mkdirSync(path.join(home, 'proj', 'src'), {recursive: true});
    const response = await ls({path: 'src', bases: [path.join(home, 'proj')]});
    assert.equal(response.status, 200);
    assert.ok((await response.json() as {path: string}).path.endsWith('proj/src'));
  });

  for (const outside of ['/etc', '/']) {
    test(`outside the roots is refused: ${outside}`, async () => {
      assert.equal((await ls({path: outside})).status, 403);
    });
  }

  test('a protected directory is refused', async () => {
    const ssh = path.join(home, '.ssh');
    fs.mkdirSync(ssh, {recursive: true});
    fs.writeFileSync(path.join(ssh, 'id_ed25519'), 'key');
    const response = await ls({path: ssh});
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /id_ed25519/);
  });

  test('a session token cannot list', async () => {
    assert.equal((await ls({path: home}, {Authorization: 'MeshSession ms1.x.y.z', 'Content-Type': 'application/json'})).status, 401);
  });

  for (const body of [[1], {path: 5}, {path: 'a\0b'}]) {
    test(`a malformed body is 400: ${JSON.stringify(body)}`, async () => {
      assert.equal((await ls(body)).status, 400);
    });
  }
});

test('?source=1 of a Markdown document is the code viewer, not the rendered page', async () => {
  const doc = path.join(home, 's.md');
  fs.writeFileSync(doc, '# title\n');
  const signed = await fetch(`${mesh.base}/api/view`, {method: 'POST', body: JSON.stringify({target: doc}), headers: bearer()});
  assert.equal(signed.status, 200);
  const url = (await signed.json() as {url: string}).url;
  const iframe = {'Sec-Fetch-Dest': 'iframe'};
  const rendered = await (await fetch(`${mesh.base}${url}`, {headers: iframe})).text();
  const source = await (await fetch(`${mesh.base}${url}?source=1`, {headers: iframe})).text();
  assert.match(rendered, /marked/);
  assert.match(source, /language: "markdown"/);
});
