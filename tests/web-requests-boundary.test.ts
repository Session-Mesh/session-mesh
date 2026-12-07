// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Request handling rules of mesh-web that only the deleted pytest files checked over HTTP:
// - uploads (POST /api/upload): the name is sanitised, the file stays in uploads/<day>/ of the cache
//   directory, a duplicate gets a numbered suffix, an empty body is 400;
// - the system browser (POST /api/external-open): only an http(s) URL with a host, handed to the opener
//   as one argument, never through a shell; a foreign Origin is refused;
// - body limits: a huge login form or JSON body is 413, a large upload is still taken.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {type Mesh, startMesh} from './mesh-server-lib.ts';

let mesh: Mesh;
let bin: string;
let opened: string;

before(async () => {
  mesh = await startMesh('requests-boundary-', {}, where => {
    // An opener that records its arguments, one per line, then a separator.
    bin = path.join(where.scratch, 'bin');
    opened = path.join(where.scratch, 'opened.log');
    fs.mkdirSync(bin);
    for (const name of ['xdg-open', 'gio', 'open']) {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nfor a in "$0" "$@"; do printf '%s\\n' "$a"; done >> '${opened}'\necho -- >> '${opened}'\n`,
        {mode: 0o755});
    }
    where.env.PATH = `${bin}:${where.env.PATH}`;
  });
});
after(async () => { await mesh?.stop(); });

const cookie = (): string => `mesh_auth=${crypto.createHmac('sha256', mesh.token()).update('session-mesh').digest('hex')}`;
const bearer = (): Record<string, string> => ({Authorization: `Bearer ${mesh.token()}`});

async function upload(name: string | undefined, data: Buffer | string): Promise<Response> {
  const query = name === undefined ? '' : `?name=${encodeURIComponent(name)}`;
  return fetch(`${mesh.base}/api/upload${query}`, {method: 'POST', body: data, headers: {Cookie: cookie()}});
}

describe('uploads', () => {
  const uploads = (): string => path.join(mesh.home, '.cache', 'session-mesh', 'uploads');
  for (const [name, expected] of [['../../x', 'x'], ['../../etc/passwd', 'passwd'], ['.bashrc', 'bashrc'],
    ['..hidden.', 'hidden'], ['café 😀.txt', 'café_.txt'], ['a b;c$(rm).txt', 'a_b_c_rm_.txt'], ['', 'file'],
    ['...', 'file'], ['/', 'file'], [undefined, 'file']] as const) {
    test(`the name ${JSON.stringify(name)} is stored as ${expected} in the day's directory`, async () => {
      const response = await upload(name, 'payload');
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const stored = (JSON.parse(text) as {path: string}).path;
      assert.match(path.basename(stored), new RegExp(`^${expected.replace(/[.$()]/g, '\\$&')}(-\\d+)?(\\.[^.]*)?$`));
      assert.equal(path.dirname(path.dirname(stored)), fs.realpathSync(uploads()));
      assert.match(path.basename(path.dirname(stored)), /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(fs.readFileSync(stored, 'utf8'), 'payload');
    });
  }

  test('duplicates get a numbered suffix, with and without an extension', async () => {
    const names: string[] = [];
    for (const content of ['1', '2', '3']) names.push((await (await upload('shot.png', content)).json() as {path: string}).path);
    assert.deepEqual(names.map(name => path.basename(name)), ['shot.png', 'shot-2.png', 'shot-3.png']);
    assert.deepEqual(names.map(name => fs.readFileSync(name, 'utf8')), ['1', '2', '3']);
    const first = (await (await upload('notes', 'a')).json() as {path: string}).path;
    const second = (await (await upload('notes', 'b')).json() as {path: string}).path;
    assert.deepEqual([path.basename(first), path.basename(second)], ['notes', 'notes-2']);
  });

  test('an empty upload is 400 and stores nothing', async () => {
    const response = await upload('empty.txt', '');
    assert.equal(response.status, 400);
    const stored = fs.existsSync(uploads()) ? fs.readdirSync(uploads(), {recursive: true}).map(String) : [];
    assert.ok(!stored.some(entry => entry.endsWith('empty.txt')), stored.join(', '));
  });

  test('a 5 MiB upload is taken', async () => {
    const response = await upload('big.bin', Buffer.alloc(5 * 1024 * 1024, 'y'));
    assert.equal(response.status, 200, await response.text());
  });
});

describe('the system browser', () => {
  const open = (url: string, headers: Record<string, string> = bearer()): Promise<Response> =>
    fetch(`${mesh.base}/api/external-open`, {method: 'POST', body: JSON.stringify({url}),
      headers: {...headers, 'Content-Type': 'application/json'}});

  test('an https URL is handed to the opener as one argument', async () => {
    const response = await open('https://example.test/a?b=1&c=$(id)');
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.deepEqual(JSON.parse(text), {ok: true});
    const deadline = Date.now() + 10_000;
    // `>>` creates the log before the opener writes to it: wait for the end of its first run
    const ran = (): boolean => fs.existsSync(opened) && fs.readFileSync(opened, 'utf8').includes('\n--\n');
    while (!ran() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    const [program, ...args] = fs.readFileSync(opened, 'utf8').split('\n--\n')[0]!.split('\n');
    assert.ok(['xdg-open', 'gio', 'open'].includes(path.basename(program!)), program);
    assert.equal(args.at(-1), 'https://example.test/a?b=1&c=$(id)');
  });

  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', '//example.test', 'https:///no-host', 'https://x.test/\ncmd']) {
    test(`${JSON.stringify(url)} is 400`, async () => {
      assert.equal((await open(url)).status, 400);
    });
  }

  test('no credential is 401, a foreign Origin is 403', async () => {
    assert.equal((await open('https://example.test', {})).status, 401);
    assert.equal((await open('https://example.test', {...bearer(), Origin: 'https://evil.example'})).status, 403);
  });
});

describe('body limits', () => {
  test('a 2 MiB login form is 413', async () => {
    const response = await fetch(`${mesh.base}/login`, {method: 'POST', body: `token=${'x'.repeat(2 * 1024 * 1024)}`,
      headers: {'Content-Type': 'application/x-www-form-urlencoded'}, redirect: 'manual'});
    assert.equal(response.status, 413);
  });

  test('a 2 MiB JSON body is 413', async () => {
    const response = await fetch(`${mesh.base}/api/organize`, {method: 'POST',
      body: `{"op":"${'x'.repeat(2 * 1024 * 1024)}"}`, headers: {...bearer(), 'Content-Type': 'application/json'}});
    assert.equal(response.status, 413);
  });
});
