// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// /static served by mesh-web itself against server.py's add_static and FileResponse: every file
// under static/, then conditional requests, ranges and odd names on a few of them. Status, fields
// (Content-Security-Policy included) and body must be the same. mesh-web is the deployed pair's (the production
// composition, server.py behind it with MESH_FRONT_OWNS_STATE=1, which binds no /static route), on a configuration
// directory of its own: server.py on its own, the oracle, owns the session-request store of its directory.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {REPO, removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse} from './web-front-lib.ts';
import {assertBackendBehind, startRealPair, type Pair} from './web-front-real-pair-lib.ts';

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

function files(dir: string, prefix = ''): string[] {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry =>
    entry.isDirectory() ? files(path.join(dir, entry.name), `${prefix}${entry.name}/`)
      : entry.isFile() ? [`${prefix}${entry.name}`] : []);
}

test('mesh-web serves /static as server.py does', {timeout: 600_000}, async t => {
  const direct = await scratchHome('front-static-direct-');
  let python: ChildProcess | undefined;
  let front: Pair | undefined;
  const frontWhere = await scratchHome('front-static-pair-');
  try {
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    // the same token and static files, a configuration directory of its own
    fs.mkdirSync(frontWhere.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(frontWhere.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(frontWhere.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    front = await startRealPair(frontWhere);
    await assertBackendBehind(frontWhere.port, token);

    const bearer = `Authorization: Bearer ${token}\r\n`;
    const get = (target: string, extra = '', method = 'GET', version = '1.1'): string =>
      `${method} ${target} HTTP/${version}\r\nHost: mesh.test\r\n${extra}Connection: close\r\n\r\n`;
    const app = await observe(direct, get('/static/app.js', bearer), false) as {headers: [string, string][]};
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
      // int() reads these by their value, not by their length
      ['range zero-padded start', 'Range: bytes=0000000000000000000-\r\n'],
      ['range zero-padded both', 'Range: bytes=0000000000000000001-0000000000000000004\r\n'],
      ['range zero-padded tail', 'Range: bytes=-0000000000000000010\r\n'],
      // values with a trailing blank, which aiohttp keeps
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

    const failures: string[] = [];
    for (let i = 0; i < cases.length; i += 8) {
      await Promise.all(cases.slice(i, i + 8).map(async ([label, request, head]) => {
        const [expected, actual] = await Promise.all([observe(direct, request, head), observe(frontWhere, request, head)]);
        try { assert.deepEqual(actual, expected); }
        catch { failures.push(`${label}:\n  python ${JSON.stringify(expected).slice(0, 700)}\n  front  ${JSON.stringify(actual).slice(0, 700)}`); }
      }));
    }
    t.diagnostic(`${cases.length} requests compared`);
    assert.deepEqual(failures, [], failures.join('\n'));

    // A static root of its own: aiohttp resolves the name (strict=False: a missing last name
    // is kept) and answers 404 when the result leaves the root, before looking for a .gz or
    // .br sibling. Here export/ links outside the root, where only report.txt.gz exists.
    const own = path.join(direct.scratch, 'own-static');
    const outside = path.join(direct.scratch, 'outside');
    fs.mkdirSync(own);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'report.txt.gz'), 'outside the root');
    fs.writeFileSync(path.join(own, 'inside.txt.gz'), 'inside the root');
    fs.symlinkSync(outside, path.join(own, 'export'));
    // the installation beside the static root: mesh-web's launch routes read its agent hook table at start
    fs.copyFileSync(path.join(REPO, 'agent-hooks.json'), path.join(direct.scratch, 'agent-hooks.json'));
    await front.stop();
    front = await startRealPair(frontWhere, own);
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
    if (python) await stopServer(python);
    removeScratch(direct.scratch);
    removeScratch(frontWhere.scratch);
  }
});
