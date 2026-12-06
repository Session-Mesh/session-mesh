// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The /view boundary over HTTP (SECURITY.md, "Viewing documents"), on mesh-web: a capability is obtained
// the way clients get one, POST /api/view with the Bearer token, and treated as an opaque prefix followed by
// the document's absolute path. A forged capability answers the same for any path (no existence oracle);
// a signature covers its document's scope and nothing else, whatever the encoding of the path; the master
// token file and a project's .env are never served; every answer carries Referrer-Policy: no-referrer;
// Range requests work. Paths with dot segments are sent verbatim on a raw connection (fetch would remove them).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, test} from 'node:test';
import {type Mesh, startMesh} from './mesh-server-lib.ts';
import {exchange, parseResponse} from './web-front-lib.ts';

let mesh: Mesh;
let home: string;

before(async () => { mesh = await startMesh('view-boundary-'); home = fs.realpathSync(mesh.home); });
after(async () => { await mesh?.stop(); });

function doc(relative: string, content: string | Buffer): string {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
  return file;
}

async function sign(target: string): Promise<string> {
  const response = await fetch(`${mesh.base}/api/view`, {method: 'POST', body: JSON.stringify({target}),
    headers: {Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json'}});
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const url = (JSON.parse(text) as {url: string}).url;
  assert.ok(url.startsWith('/view/') && decodeURIComponent(url).endsWith(target), url);
  return url;
}

/** The signed prefix of `url` (for `signed`), followed by `other`. */
const swap = (url: string, signed: string, other: string): string => url.slice(0, url.length - signed.length) + other;

/** GET `target` verbatim (no client-side normalisation). */
async function get(target: string, headers = ''): Promise<{status: number; body: string; headers: Map<string, string>}> {
  const {data} = await exchange(mesh.port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}Connection: close\r\n\r\n`,
    {quiet: 2000, first: 30000});
  const parsed = parseResponse(data);
  return {status: parsed.status, body: parsed.body.toString('latin1'), headers: new Map(parsed.headers)};
}

describe('/view without a valid capability', () => {
  test('a forged capability gets the same 403 for an existing file, a missing one and paths outside the roots', async () => {
    const exists = doc('oracle/exists.txt', 'x');
    const forged = `/view/v2.f.${Math.floor(Date.now() / 1000) + 3600}.${'0'.repeat(32)}`;
    const answers = new Set<string>();
    for (const target of [exists, path.join(home, 'oracle', 'missing.txt'), '/etc/passwd', '/nonexistent/x']) {
      const {status, body} = await get(`${forged}${target}`);
      answers.add(JSON.stringify([status, body]));
    }
    assert.equal(answers.size, 1, [...answers].join('\n'));
    assert.equal(JSON.parse([...answers][0]!)[0], 403);
  });

  test('a wrong signature is 403', async () => {
    const page = doc('wrong/page.html', 'x');
    assert.equal((await get(`/view/${'0'.repeat(32)}${page}`)).status, 403);
  });

  test('POST /api/view refuses a document outside the roots, and a NUL byte in a target is 404', async () => {
    const view = (target: string) => fetch(`${mesh.base}/api/view`, {method: 'POST', body: JSON.stringify({target}),
      headers: {Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json'}});
    assert.equal((await view('/etc/passwd')).status, 403);
    assert.equal((await view(`${home}/doc\0.html`)).status, 404);
  });
});

describe('the scope of a capability', () => {
  test('a sibling directory is 403, a subdirectory is served, a missing file in scope is 404', async () => {
    const page = doc('scope/a/page.html', 'a');
    const other = doc('scope/b/secret.txt', 'b');
    const image = doc('scope/a/img/logo.svg', '<svg/>');
    const url = await sign(page);
    assert.equal((await get(swap(url, page, other))).status, 403);
    assert.equal((await get(swap(url, page, image))).status, 200);
    assert.equal((await get(swap(url, page, path.join(home, 'scope', 'a', 'nope.html')))).status, 404);
  });

  test('a path outside the roots is refused, dot segments do not leave the roots or the signed directory', async () => {
    const page = doc('dots/docs/page.html', 'p');
    doc('dots/other/secret.txt', 'SECRET');
    const url = await sign(page);
    const outside = await get(swap(url, page, '/etc/passwd'));
    assert.equal(outside.status, 403);
    assert.doesNotMatch(outside.body, /root:/);
    const escape = '/..'.repeat(home.split('/').length + 2);
    const up = await get(swap(url, page, `${home}${escape}/etc/passwd`));
    assert.ok([403, 404].includes(up.status), String(up.status));
    assert.doesNotMatch(up.body, /root:/);
    const sideways = await get(swap(url, page, `${home}/dots/docs/../other/secret.txt`));
    assert.equal(sideways.status, 403);
    assert.doesNotMatch(sideways.body, /SECRET/);
  });

  for (const tail of ['/..%2F.env', '/%2e%2e/.env', '/../.env', '/..%2F..%2Fsibling.txt', '/%2e%2e/%2e%2e/sibling.txt',
    '/%252e%252e/.env', '/b/c/d/deep.txt', '/b/c/d/../../c/d/deep.txt', '/DOC.HTML']) {
    test(`an encoded traversal stays inside the scope: ${tail}`, async () => {
      const page = doc(`enc${tail.length}/p/a/doc.html`, 'x');
      const project = path.dirname(path.dirname(page));
      fs.mkdirSync(path.join(project, 'a', 'b', 'c', 'd'), {recursive: true});
      fs.writeFileSync(path.join(project, '.env'), 'DOTSECRET');
      fs.writeFileSync(path.join(path.dirname(project), 'sibling.txt'), 'SIBLING');
      fs.writeFileSync(path.join(project, 'a', 'b', 'c', 'd', 'deep.txt'), 'DEEP');
      const base = (await sign(page)).replace(/\/[^/]*$/, '');
      const {status, body} = await get(base + tail);
      assert.ok([403, 404].includes(status), `${tail}: ${status} ${body.slice(0, 80)}`);
      assert.doesNotMatch(body, /DOTSECRET|SIBLING/);
    });
  }

  // server.py answered 403; mesh-web refuses the request target as malformed (400), before any file is read.
  test('a NUL byte in the served path is refused before any file is read', async () => {
    const page = doc('nul/proj/doc.html', 'x');
    const url = await sign(page);
    assert.equal((await get(`${url}%00.png`)).status, 400);
    assert.equal((await get(`${url.replace(/\/[^/]*$/, '/missing')}%00.png`)).status, 400);
  });

  test('a capability for a document in the home does not serve the master token file', async () => {
    const page = doc('evil.md', '# hi');
    const token = path.join(mesh.confDir, 'token');
    const answer = await get(swap(await sign(page), page, fs.realpathSync(token)));
    assert.notEqual(answer.status, 200);
    assert.ok(!answer.body.includes(mesh.token()));
  });

  test("a README's capability does not serve the project's .env", async () => {
    const readme = doc('proj/README.md', '# proj');
    const dotenv = doc('proj/sub/.env', 'SECRET=1\n');
    const answer = await get(swap(await sign(readme), readme, dotenv));
    assert.notEqual(answer.status, 200);
    assert.doesNotMatch(answer.body, /SECRET=1/);
  });

  for (const name of ['nope.js', '..%2F..%2Fserver.py', 'THIRD_PARTY.md']) {
    test(`/viewlib serves only its own files: ${name} is 404`, async () => {
      assert.equal((await get(`/viewlib/${name}`)).status, 404);
    });
  }
});

describe('/view answers', () => {
  for (const name of ['page.html', 'readme.md', 'file.pdf', 'image.png']) {
    test(`${name} carries Referrer-Policy: no-referrer`, async () => {
      const file = doc(`referrer/${name}`, 'x');
      const answer = await get(await sign(file));
      assert.equal(answer.status, 200);
      assert.equal(answer.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(answer.headers.get('cross-origin-resource-policy'), undefined);
    });
  }

  test('a Range request gets 206 and the bytes asked for', async () => {
    const file = doc('range/proj/clip.mp4', Buffer.from(Array.from({length: 1024}, (_, i) => i % 256)));
    const {data} = await exchange(mesh.port, `GET ${await sign(file)} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=10-19\r\n`
      + 'Connection: close\r\n\r\n', {quiet: 2000, first: 30000});
    const answer = parseResponse(data);
    assert.equal(answer.status, 206);
    assert.deepEqual([...answer.body], Array.from({length: 10}, (_, i) => i + 10));
    assert.equal(new Map(answer.headers).get('content-type'), 'video/mp4');
  });
});
