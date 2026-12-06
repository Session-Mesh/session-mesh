// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// /static served by mesh-web itself (the production composition): every file under static/, then conditional
// requests, ranges and odd names on a few of them. Each status is pinned, and every file's body; the fields of
// the conditional answers are checked where they decide the outcome.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, scratchHome, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, startFront, type Front} from './web-front-lib.ts';

const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);

async function observe(where: Scratch, request: string, head: boolean): Promise<unknown> {
  const {data} = await exchange(where.port, request, {quiet: 3000});
  try {
    const r = parseResponse(data, head);
    const headers = r.headers.filter(([n]) => !VOLATILE.has(n)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return {status: r.status, headers, body: r.body.toString('latin1')};
  } catch (error) {
    return `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 160))}`;
  }
}

/** The answers that are not 200, by request. */
const NOT_200: Record<string, number> = {
  'HEAD, missing file': 404,
  'HTTP/1.0, missing file': 404,
  'If-Match, garbage': 412,
  'If-Match, garbage, HEAD': 412,
  'If-Match, other': 412,
  'If-Match, other, HEAD': 412,
  'If-Match, weak': 412,
  'If-Match, weak, HEAD': 412,
  'If-Modified-Since, asctime future': 304,
  'If-Modified-Since, asctime future, HEAD': 304,
  'If-Modified-Since, same': 304,
  'If-Modified-Since, same, HEAD': 304,
  'If-Modified-Since, same, trailing space': 304,
  'If-Modified-Since, same, trailing space, HEAD': 304,
  'If-None-Match, any': 304,
  'If-None-Match, any, HEAD': 304,
  'If-None-Match, list': 304,
  'If-None-Match, list, HEAD': 304,
  'If-None-Match, same': 304,
  'If-None-Match, same, HEAD': 304,
  'If-None-Match, weak': 304,
  'If-None-Match, weak, HEAD': 304,
  'If-Unmodified-Since, old': 412,
  'If-Unmodified-Since, old, HEAD': 412,
  'name /static': 403,
  'name /static/': 403,
  'name /static//etc/passwd': 404,
  'name /static/APP.JS': 404,
  'name /static/a%2Fb': 404,
  'name /static/app.js/x': 404,
  'name /static/i18n': 403,
  'name /static/i18n/': 403,
  'name /static/icons/': 403,
  'name /static/nope.js': 404,
  'no credential /static/app.js': 302,
  'no credential /static/nope': 302,
  'range -0': 206,
  'range -0, HEAD': 206,
  'range -10': 206,
  'range -10, HEAD': 206,
  'range 0-3': 206,
  'range 0-3, HEAD': 206,
  'range 0-3, trailing space': 416,
  'range 0-3, trailing space, HEAD': 416,
  'range 5-': 206,
  'range 5-, HEAD': 206,
  'range beyond': 416,
  'range beyond, HEAD': 416,
  'range empty': 416,
  'range empty, HEAD': 416,
  'range end beyond': 206,
  'range end beyond, HEAD': 206,
  'range other unit': 416,
  'range other unit, HEAD': 416,
  'range reversed': 416,
  'range reversed, HEAD': 416,
  'range two': 416,
  'range two, HEAD': 416,
  'range with If-Range etag': 206,
  'range with If-Range etag, HEAD': 206,
  'range with If-Range future': 206,
  'range with If-Range future, HEAD': 206,
  'range zero-padded both': 206,
  'range zero-padded both, HEAD': 206,
  'range zero-padded start': 206,
  'range zero-padded start, HEAD': 206,
  'range zero-padded tail': 206,
  'range zero-padded tail, HEAD': 206,
};

function files(dir: string, prefix = ''): string[] {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry =>
    entry.isDirectory() ? files(path.join(dir, entry.name), `${prefix}${entry.name}/`)
      : entry.isFile() ? [`${prefix}${entry.name}`] : []);
}

test('mesh-web serves /static', {timeout: 600_000}, async t => {
  let front: Front | undefined;
  const frontWhere = await scratchHome('front-static-');
  try {
    const token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(frontWhere.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(frontWhere.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(frontWhere.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    front = await startFront(frontWhere.env, frontWhere.port);

    const bearer = `Authorization: Bearer ${token}\r\n`;
    const get = (target: string, extra = '', method = 'GET', version = '1.1'): string =>
      `${method} ${target} HTTP/${version}\r\nHost: mesh.test\r\n${extra}Connection: close\r\n\r\n`;
    const app = await observe(frontWhere, get('/static/app.js', bearer), false) as {headers: [string, string][]};
    const etag = app.headers.find(([n]) => n === 'etag')![1];
    const modified = app.headers.find(([n]) => n === 'last-modified')![1];

    const cases: [string, string, boolean][] = files(path.join(REPO, 'static'))
      .map(name => [`GET ${name}`, get(`/static/${name}`, bearer), false] as [string, string, boolean]);
    const conditional: [string, string][] = [
      ['If-None-Match, same', `If-None-Match: ${etag}\r\n`],
      ['If-None-Match, weak', `If-None-Match: W/${etag}\r\n`],
      ['If-None-Match, list', `If-None-Match: "x", ${etag}\r\n`],
      ['If-None-Match, garbage first', `If-None-Match: x, ${etag}\r\n`],
      ['If-None-Match, any', 'If-None-Match: *\r\n'],
      ['If-None-Match, other', 'If-None-Match: "other"\r\n'],
      ['If-Match, same', `If-Match: ${etag}\r\n`],
      ['If-Match, weak', `If-Match: W/${etag}\r\n`],
      ['If-Match, other', 'If-Match: "other"\r\n'],
      ['If-Match, garbage', 'If-Match: garbage\r\n'],
      ['If-Modified-Since, same', `If-Modified-Since: ${modified}\r\n`],
      ['If-Modified-Since, old', 'If-Modified-Since: Sun, 06 Nov 1994 08:49:37 GMT\r\n'],
      ['If-Modified-Since, RFC 850', 'If-Modified-Since: Sunday, 06-Nov-94 08:49:37 GMT\r\n'],
      ['If-Modified-Since, asctime future', 'If-Modified-Since: Sun Nov  6 08:49:37 2094\r\n'],
      ['If-Modified-Since, unreadable', 'If-Modified-Since: yesterday\r\n'],
      ['If-Unmodified-Since, old', 'If-Unmodified-Since: Sun, 06 Nov 1994 08:49:37 GMT\r\n'],
      ['If-Unmodified-Since, future', 'If-Unmodified-Since: Sun, 06 Nov 2094 08:49:37 GMT\r\n'],
      ['range 0-3', 'Range: bytes=0-3\r\n'],
      ['range 5-', 'Range: bytes=5-\r\n'],
      ['range -10', 'Range: bytes=-10\r\n'],
      ['range -0', 'Range: bytes=-0\r\n'],
      ['range beyond', 'Range: bytes=999999999-\r\n'],
      ['range end beyond', 'Range: bytes=10-999999999999999999999\r\n'],
      ['range reversed', 'Range: bytes=3-1\r\n'],
      ['range empty', 'Range: bytes=-\r\n'],
      ['range two', 'Range: bytes=0-1,3-4\r\n'],
      // read by their value, not by their length
      ['range zero-padded start', 'Range: bytes=0000000000000000000-\r\n'],
      ['range zero-padded both', 'Range: bytes=0000000000000000001-0000000000000000004\r\n'],
      ['range zero-padded tail', 'Range: bytes=-0000000000000000010\r\n'],
      // values with a trailing blank, which is kept
      ['range 0-3, trailing space', 'Range: bytes=0-3 \r\n'],
      ['If-None-Match, same, trailing space', `If-None-Match: ${etag} \r\n`],
      ['If-None-Match, same, trailing tab', `If-None-Match: ${etag}\t\r\n`],
      ['If-Modified-Since, same, trailing space', `If-Modified-Since: ${modified} \r\n`],
      ['range other unit', 'Range: items=0-3\r\n'],
      ['range with If-Range past', 'Range: bytes=0-3\r\nIf-Range: Sun, 06 Nov 1994 08:49:37 GMT\r\n'],
      ['range with If-Range future', 'Range: bytes=0-3\r\nIf-Range: Sun, 06 Nov 2094 08:49:37 GMT\r\n'],
      ['range with If-Range etag', `Range: bytes=0-3\r\nIf-Range: ${etag}\r\n`],
      ['accept gzip, no sibling', 'Accept-Encoding: gzip, br\r\n'],
    ];
    for (const [label, extra] of conditional) {
      cases.push([`${label}`, get('/static/app.js', bearer + extra), false]);
      cases.push([`${label}, HEAD`, get('/static/app.js', bearer + extra, 'HEAD'), true]);
    }
    for (const target of ['/static', '/static/', '/static/i18n', '/static/i18n/', '/static/nope.js', '/static/app.js/x',
      '/static//etc/passwd', '/static/app.js/', '/static/%61pp.js', '/static/APP.JS', '/static/board.html',
      '/static/index.html', '/static/login.html', '/static/i18n//en.json', '/static/icons/', '/static/a%2Fb'])
      cases.push([`name ${target}`, get(target, bearer), false]);
    for (const target of ['/static/login.js', '/static/login.css', '/static/icons/icon-192.png', '/static/app.js', '/static/nope'])
      cases.push([`no credential ${target}`, get(target), false]);
    cases.push(['HTTP/1.0, missing file', get('/static/nope.js', bearer, 'GET', '1.0'), false]);
    cases.push(['HTTP/1.0, file', get('/static/login.css', bearer, 'GET', '1.0'), false]);
    cases.push(['HEAD, missing file', get('/static/nope.js', bearer, 'HEAD'), true]);

    const seen: Record<string, number> = {};
    const failures: string[] = [];
    for (let i = 0; i < cases.length; i += 8) {
      await Promise.all(cases.slice(i, i + 8).map(async ([label, request, head]) => {
        const answer = await observe(frontWhere, request, head);
        if (typeof answer === 'string') { failures.push(`${label}: ${answer}`); return; }
        const {status, body} = answer as {status: number; body: string};
        seen[label] = status;
        // every file whole, as it is on disk
        if (label.startsWith('GET ') && status === 200
          && body !== fs.readFileSync(path.join(REPO, 'static', label.slice(4))).toString('latin1'))
          failures.push(`${label}: the body is not the file's`);
      }));
    }
    t.diagnostic(`${cases.length} requests`);
    assert.deepEqual(failures, [], failures.join('\n'));
    const expected: Record<string, number> = {...NOT_200};
    for (const [label] of cases) expected[label] ??= 200;
    assert.deepEqual(seen, expected, 'the statuses');

    // A static root of its own: mesh-web resolves the name (a missing last name
    // is kept) and answers 404 when the result leaves the root, before looking for a .gz or
    // .br sibling. Here export/ links outside the root, where only report.txt.gz exists.
    const own = path.join(frontWhere.scratch, 'own-static');
    const outside = path.join(frontWhere.scratch, 'outside');
    fs.mkdirSync(own);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'report.txt.gz'), 'outside the root');
    fs.writeFileSync(path.join(own, 'inside.txt.gz'), 'inside the root');
    fs.symlinkSync(outside, path.join(own, 'export'));
    // the installation beside the static root: mesh-web's launch routes read its agent hook table at start
    fs.copyFileSync(path.join(REPO, 'agent-hooks.json'), path.join(frontWhere.scratch, 'agent-hooks.json'));
    await front.stop();
    front = await startFront(frontWhere.env, frontWhere.port, '127.0.0.1', [], own);
    const gzip = bearer + 'Accept-Encoding: gzip\r\n';
    const escaped = parseResponse((await exchange(frontWhere.port, get('/static/export/report.txt', gzip))).data, false);
    assert.equal(escaped.status, 404);
    assert.equal(escaped.body.toString('latin1'), '404: Not Found');
    const kept = parseResponse((await exchange(frontWhere.port, get('/static/inside.txt', gzip))).data, false);
    assert.equal(kept.status, 200);
    assert.equal(kept.headers.find(([n]) => n === 'content-encoding')?.[1], 'gzip');
    assert.equal(kept.body.toString('latin1'), 'inside the root');
  } finally {
    await front?.stop();
    removeScratch(frontWhere.scratch);
  }
});
