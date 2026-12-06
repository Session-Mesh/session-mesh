// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/upload and POST /api/external-open answered by mesh-web (ocaml/web/files_routes.ml): each request must
// get the status, headers and body recorded in tests/fixtures/golden/web-front-files.json, server.py's answers byte
// for byte, and leave the same files in the uploads directory and give the same argv to the desktop opener (the
// scratch directory and the day's date as placeholders). Then the Unicode tables the routes use (Python 3.12's \w,
// and the characters whose NFKC form urlsplit refuses in a network location) must equal Python 3.12's over every code
// point, recorded in tests/fixtures/golden/web-front-files-unicode.json (tests/helpers/golden.ts). MESH_WRITE_VECTORS=1
// rewrites both from the server the harness starts and from MESH_PYTHON, which must then be Python 3.12
// (MESH_HARNESS_BACKEND=python records server.py's answers while it exists).
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual} from 'node:util';
import {Golden, GOLDEN_DIR} from './helpers/golden.ts';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {nativeProbe} from './native-probe.ts';
import {exchange, parseResponse, sleep, startFront, type Front} from './web-front-lib.ts';

const PROBE = nativeProbe('MESH_FRONT_FILES_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';
const GOLDEN = path.join(GOLDEN_DIR, 'web-front-files.json');
// lengths in the answers (Content-Length) count the scratch folder's path: it is made under /tmp, as when the
// answers were recorded
process.env.TMPDIR = '/tmp';
const WRITE = process.env.MESH_WRITE_VECTORS === '1';
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = 'ab'.repeat(16);
const DAY_SECONDS = 86_400;

type Auth = 'none' | 'bearer' | 'cookie' | 'session-token';

type Vector = {
  name: string;
  path: string;
  auth?: Auth;
  body?: Buffer | string;
  chunked?: boolean;
  declared?: number;        // a Content-Length sent without its body
  contentType?: string;
  method?: string;
  setup?: (where: Where) => void;
};

type Where = {scratch: Scratch; uploads: string; bin: string; opened: string; outside: string};

function sessionToken(master: string): string {
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0agent1\0${NONCE}`).digest('hex');
  return `ms1.agent1.${NONCE}.${mac}`;
}

function credentials(auth: Auth, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'none': return '';
    case 'session-token': return `Authorization: MeshSession ${sessionToken(token)}\r\n`;
  }
}

function requestOf(v: Vector, token: string): Buffer {
  const body = v.body === undefined ? undefined : Buffer.isBuffer(v.body) ? v.body : Buffer.from(v.body, 'utf8');
  let framing = '';
  let payload = body ?? Buffer.alloc(0);
  if (v.chunked) {
    framing = 'Transfer-Encoding: chunked\r\n';
    const pieces: Buffer[] = [];
    for (let at = 0; at < payload.length; at += 7) {
      const piece = payload.subarray(at, at + 7);
      pieces.push(Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n'));
    }
    pieces.push(Buffer.from('0\r\n\r\n'));
    payload = Buffer.concat(pieces);
  } else if (v.declared !== undefined) {
    framing = `Content-Length: ${v.declared}\r\n`;
    payload = Buffer.alloc(0);
  } else if (body !== undefined) {
    framing = `Content-Length: ${body.length}\r\n`;
  }
  const head = `${v.method ?? 'POST'} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth ?? 'cookie', token)}`
    + (v.contentType ? `Content-Type: ${v.contentType}\r\n` : '') + framing + 'Connection: close\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), payload]);
}

function localDay(at: number): string {
  const d = new Date(at * 1000);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

const today = (): string => localDay(Date.now() / 1000);

/** The tree under `root`: each entry with its type, mode, size and content (or link target), sorted. */
function tree(root: string, scratch: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let names: string[];
    try { names = fs.readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const st = fs.lstatSync(full);
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isSymbolicLink()) out.push(`L ${rel} -> ${fs.readlinkSync(full).replaceAll(scratch, '<scratch>')}`);
      else if (st.isDirectory()) { out.push(`D ${rel} ${mode}`); walk(full); }
      else out.push(`F ${rel} ${mode} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').slice(0, 16)}`);
    }
  };
  walk(root);
  return out;
}

const OPENER = (log: string): string => `#!/bin/sh\nprintf '%s\\n' "\${0##*/}" "$@" >> '${log}'\n`;

function installOpener(where: Where, name: 'xdg-open' | 'gio', on = true): void {
  const file = path.join(where.bin, name);
  if (on) fs.writeFileSync(file, OPENER(where.opened), {mode: 0o755});
  else fs.rmSync(file, {force: true});
}

function oldDay(where: Where, name: string, ageDays: number, fill: (dir: string) => void): void {
  const dir = path.join(where.uploads, name);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fill(dir);
  const at = Date.now() / 1000 - ageDays * DAY_SECONDS;
  fs.utimesSync(dir, at, at);
}

function vectors(): Vector[] {
  const up = (name: string, query: string, body: Buffer | string = 'hello\n', extra: Partial<Vector> = {}): Vector =>
    ({name: `upload: ${name}`, path: `/api/upload${query}`, body, ...extra});
  const open = (name: string, body: string | Buffer, extra: Partial<Vector> = {}): Vector =>
    ({name: `external-open: ${name}`, path: '/api/external-open', body, contentType: 'application/json', ...extra});
  const url = (value: unknown): string => JSON.stringify({url: value});
  return [
    up('a name', '?name=a.txt'),
    up('the same name again', '?name=a.txt', 'second'),
    up('and a third time', '?name=a.txt', 'third'),
    up('no name', ''),
    up('an empty name', '?name='),
    up('a name without its value', '?name'),
    up('the first of two names', '?name=one.txt&name=two.txt'),
    up('another parameter first', '?x=1&name=b.bin'),
    up('a path', '?name=../../etc/passwd'),
    up('a path ending in a slash', '?name=dir/sub/'),
    up('dot dot', '?name=%2e%2e'),
    up('a dot file', '?name=.hidden'),
    up('runs of other characters', '?name=a%20b%20%20c%21%21.tar.gz'),
    up('plus signs', '?name=a+b%2Bc'),
    up('kept punctuation', '?name=me@host+1-2_3.txt'),
    up('leading and trailing dots and underscores', '?name=__.._x._.'),
    up('only separators', '?name=%20%20%20'),
    up('accents', '?name=%C3%A9t%C3%A9.txt'),
    up('a combining mark', '?name=e%CC%81.txt'),
    up('scripts and numbers', '?name=%E4%B8%AD%E6%96%87%D9%A3%C2%B2%E2%85%A7%E2%91%A0.txt'),
    up('an emoji', '?name=%F0%9F%98%80x.png'),
    up('a letter of Unicode 16', '?name=a%E1%B2%89b.txt'),
    up('invalid UTF-8', '?name=%ff%fe.txt'),
    up('a truncated sequence', '?name=x%e2%82y'),
    up('a bad escape', '?name=%zz%4'),
    up('a NUL', '?name=a%00b'),
    up('a name too long for the file system', `?name=${'n'.repeat(300)}.txt`),
    up('an empty body', '?name=empty.txt', ''),
    up('a chunked body', '?name=chunked.txt', 'one two three four five', {chunked: true}),
    up('an empty chunked body', '?name=nothing.txt', '', {chunked: true}),
    up('binary data', '?name=bin', Buffer.from([0, 1, 2, 255, 254, 13, 10])),
    up('a body of 1 MiB and one byte', '?name=big', Buffer.alloc(1024 * 1024 + 1, 0x61)),
    up('a declared length over 200 MiB', '?name=huge', undefined, {declared: 200 * 1024 * 1024 + 1}),
    up('bearer', '?name=bearer.txt', 'x', {auth: 'bearer'}),
    up('no credential', '?name=anon.txt', 'x', {auth: 'none'}),
    up('a session token', '?name=agent.txt', 'x', {auth: 'session-token'}),
    up('GET', '?name=get.txt', undefined, {method: 'GET'}),
    up('a symbolic link in the place of the file', '?name=linked.txt', 'x', {setup: w => {
      fs.mkdirSync(path.join(w.uploads, today()), {recursive: true, mode: 0o700});
      fs.symlinkSync(path.join(w.outside, 'target'), path.join(w.uploads, today(), 'linked.txt'));
    }}),
    up('old days are removed, not their links\' targets', '?name=after-clean.txt', 'x', {setup: w => {
      oldDay(w, '2000-01-01', 15, d => {
        fs.writeFileSync(path.join(d, 'old.txt'), 'old');
        fs.symlinkSync(path.join(w.outside, 'target'), path.join(d, 'link'));
      });
      oldDay(w, '2000-01-02', 15, d => {
        fs.writeFileSync(path.join(d, 'f'), 'f');
        fs.mkdirSync(path.join(d, 'sub'));
      });
      oldDay(w, '2000-01-03', 13, d => fs.writeFileSync(path.join(d, 'recent.txt'), 'r'));
      // an old directory reached through a link is not entered
      fs.mkdirSync(path.join(w.outside, 'old-day'), {recursive: true});
      fs.writeFileSync(path.join(w.outside, 'old-day', 'keep.txt'), 'k');
      const old = Date.now() / 1000 - 15 * DAY_SECONDS;
      fs.utimesSync(path.join(w.outside, 'old-day'), old, old);
      fs.symlinkSync(path.join(w.outside, 'old-day'), path.join(w.uploads, '2000-01-04'));
      fs.writeFileSync(path.join(w.uploads, 'stray-file'), 's');
    }}),
    up('the day directory is a link', '?name=day-link.txt', 'x', {setup: w => {
      fs.rmSync(path.join(w.uploads, today()), {recursive: true, force: true});
      fs.mkdirSync(path.join(w.outside, 'day'), {recursive: true});
      fs.symlinkSync(path.join(w.outside, 'day'), path.join(w.uploads, today()));
    }}),
    up('the day directory is a file', '?name=day-file.txt', 'x', {setup: w => {
      fs.rmSync(path.join(w.uploads, today()), {recursive: true, force: true});
      fs.writeFileSync(path.join(w.uploads, today()), 'not a directory');
    }}),
    up('the uploads directory is a link', '?name=root-link.txt', 'x', {setup: w => {
      fs.rmSync(w.uploads, {recursive: true, force: true});
      fs.mkdirSync(path.join(w.outside, 'uploads'), {recursive: true});
      fs.symlinkSync(path.join(w.outside, 'uploads'), w.uploads);
    }}),
    up('the uploads directory is made again, private', '?name=fresh.txt', 'x', {setup: w => {
      fs.rmSync(w.uploads, {recursive: true, force: true});
    }}),
    up('a group-readable uploads directory is made private', '?name=mode.txt', 'x', {setup: w => {
      fs.chmodSync(w.uploads, 0o755);
    }}),

    open('a URL', url('https://example.com/a?b=1#c')),
    open('http', url('http://example.com')),
    open('upper-case scheme', url('HTTPS://EXAMPLE.COM/')),
    open('a leading blank', url('  https://example.com/')),
    open('a trailing blank', url('https://example.com/ ')),
    open('DEL', url('https://example.com/\u007f')),
    open('a control character', url('https://example.com/\u0001')),
    open('a newline', url('https://example.com/\n')),
    open('ftp', url('ftp://example.com/')),
    open('no network location', url('https:example.com')),
    open('an empty network location', url('https:///path')),
    open('no scheme', url('//example.com/')),
    open('a scheme with a digit first', url('1https://example.com/')),
    open('credentials', url('https://user:pass@example.com/')),
    open('IPv6', url('https://[::1]/')),
    open('IPv6 and a port', url('https://[2001:db8::1]:8443/x')),
    open('IPv6 with a scope', url('https://[fe80::1%25eth0]/')),
    open('IPv6 with an IPv4 tail', url('https://[::ffff:10.0.0.1]/')),
    open('IPv6, too many parts', url('https://[1:2:3:4:5:6:7:8:9]/')),
    open('IPv6, two gaps', url('https://[1::2::3]/')),
    open('IPv6, a leading colon', url('https://[:1:2:3:4:5:6:7]/')),
    open('IPv6, a hextet too long', url('https://[12345::]/')),
    open('IPv6, an IPv4 tail with a leading zero', url('https://[::ffff:010.0.0.1]/')),
    open('IPv4 in brackets', url('https://[10.0.0.1]/')),
    open('IPvFuture', url('https://[v1.fe]/')),
    open('IPvFuture without a dot', url('https://[v1fe]/')),
    open('an opening bracket alone', url('https://[::1/')),
    open('a closing bracket alone', url('https://::1]/')),
    open('text before the bracket', url('https://a[::1]/')),
    open('text after the bracket', url('https://[::1]x/')),
    open('brackets in the credentials', url('https://[u]@example.com/')),
    open('an accent in the host', url('https://exámple.com/')),
    open('a character NFKC makes "a/c"', url('https://ex℀mple.com/')),
    open('a full-width solidus', url('https://a／b/')),
    open('a full-width colon in the credentials', url('https://u：@example.com/')),
    open('a full-width solidus in the path', url('https://example.com/／')),
    open('a letter of Unicode 16 in the host', url('https://aᲉ.com/')),
    open('16384 code points', url('https://e.com/' + 'é'.repeat(16384 - 14))),
    open('16385 code points', url('https://e.com/' + 'é'.repeat(16385 - 14))),
    open('not a string', url(1)),
    open('null', url(null)),
    open('a list', '["https://example.com/"]'),
    open('no url field', '{"href": "https://example.com/"}'),
    open('a repeated key', '{"url": "ftp://x", "url": "https://example.com/"}'),
    open('NaN', '{"url": NaN}'),
    open('not JSON', 'https://example.com/'),
    open('an empty body', ''),
    open('not UTF-8', Buffer.from([0x7b, 0x22, 0x75, 0x72, 0x6c, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])),
    open('a body of 1 MiB and one byte', '{"url": "' + 'a'.repeat(1024 * 1024 - 9) + '"}'),
    open('no content type', url('https://example.com/'), {contentType: undefined}),
    open('a session token', url('https://example.com/'), {auth: 'session-token'}),
    open('bearer', url('https://example.com/'), {auth: 'bearer'}),
    open('no credential', url('https://example.com/'), {auth: 'none'}),
    open('gio only', url('https://example.com/gio'), {setup: w => { installOpener(w, 'xdg-open', false); installOpener(w, 'gio'); }}),
    open('no opener', url('https://example.com/none'), {setup: w => { installOpener(w, 'gio', false); }}),
    open('an opener that is not executable', url('https://example.com/noexec'), {setup: w => {
      fs.writeFileSync(path.join(w.bin, 'xdg-open'), OPENER(w.opened), {mode: 0o644});
    }}),
    open('the opener again', url('https://example.com/again'), {setup: w => installOpener(w, 'xdg-open')}),
  ];
}

type Observed = {response: unknown; uploads: string[]; outside: string[]; opened: string | null};

async function observe(where: Where, token: string, v: Vector): Promise<Observed> {
  v.setup?.(where);
  fs.rmSync(where.opened, {force: true});
  const {data} = await exchange(where.scratch.port, requestOf(v, token), {quiet: 3000});
  let response: unknown;
  try {
    const parsed = parseResponse(data, v.method === 'HEAD');
    response = {status: parsed.status,
      headers: parsed.headers.filter(([n]) => !VOLATILE.has(n)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      body: parsed.body.toString('latin1').replaceAll(where.scratch.scratch, '<scratch>')};
  } catch (error) { response = `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
  // the opener is started and not waited for: give it time to write
  let opened: string | null = null;
  // up to 3 s after a 200 (the opener was started), 200 ms otherwise (it must not run)
  const started = (response as {status?: number}).status === 200;
  for (let i = 0; v.path.startsWith('/api/external-open') && i < (started ? 120 : 8); i += 1) {
    try { opened = fs.readFileSync(where.opened, 'utf8'); if (opened.endsWith('\n')) break; } catch { /* not yet */ }
    await sleep(25);
  }
  return {response, uploads: tree(where.uploads, where.scratch.scratch), outside: tree(where.outside, where.scratch.scratch), opened};
}

async function prepare(prefix: string): Promise<Where> {
  const scratch = await scratchHome(prefix);
  const bin = path.join(scratch.scratch, 'bin');
  fs.mkdirSync(bin, {mode: 0o700});
  const outside = path.join(scratch.scratch, 'outside');
  fs.mkdirSync(outside, {mode: 0o700});
  fs.writeFileSync(path.join(outside, 'target'), 'outside');
  const where = {scratch, uploads: path.join(scratch.env.MESH_CACHE_DIR!, 'uploads'), bin, opened: path.join(scratch.scratch, 'opened'), outside};
  fs.mkdirSync(scratch.env.MESH_CACHE_DIR!, {recursive: true, mode: 0o700});
  fs.mkdirSync(scratch.confDir, {recursive: true, mode: 0o700});
  // only the fake openers: the desktop's own opener must never run
  // (a server.py being recorded is started by MESH_PYTHON, an absolute path)
  scratch.env.PATH = bin;
  installOpener(where, 'xdg-open');
  return where;
}

test('native upload stores all 5 MiB privately with umask 000 and repairs the upload directory', {timeout: 30_000}, async () => {
  const where = await scratchHome('front-upload-native-');
  const uploads = path.join(where.env.MESH_CACHE_DIR!, 'uploads');
  const token = crypto.randomBytes(32).toString('hex');
  const mode = (file: string): number => fs.statSync(file).mode & 0o7777;
  let mesh: Front | undefined;
  try {
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), `${token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    mesh = await startFront(where.env, where.port, undefined, ['/bin/sh', '-c', 'umask 000; exec "$@"', 'sh']);

    const upload = async (name: string, body: Buffer | string): Promise<string> => {
      const request = requestOf({name, path: `/api/upload?name=${encodeURIComponent(name)}`, body}, token);
      const response = parseResponse((await exchange(where.port, request, {quiet: 3000})).data);
      assert.equal(response.status, 200, response.body.toString());
      const {path: stored}: {path: string} = JSON.parse(response.body.toString());
      assert.equal(path.basename(stored), name);
      assert.equal(path.dirname(path.dirname(stored)), uploads);
      return stored;
    };

    const bytes = Buffer.alloc(5 * 1024 * 1024, 0x79);
    const stored = await upload('big.bin', bytes);
    assert.ok(fs.readFileSync(stored).equals(bytes), 'the stored file contains every upload byte');
    assert.deepEqual([mode(uploads), mode(path.dirname(stored)), mode(stored)], [0o700, 0o700, 0o600]);

    fs.chmodSync(uploads, 0o755);
    const second = await upload('second.txt', 'again');
    assert.equal(mode(uploads), 0o700);
    assert.equal(fs.readFileSync(second, 'utf8'), 'again');
  } finally {
    await mesh?.stop();
    removeScratch(where.scratch);
  }
});

test('mesh-web answers POST /api/upload and /api/external-open as recorded', {timeout: 600_000}, async () => {
  const where = await prepare('front-files-');
  let started: Awaited<ReturnType<typeof runServer>> | undefined;
  try {
    started = await runServer(where.scratch);
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(where.scratch.confDir, 'token'), 'utf8').trim();
    const observed: Record<string, unknown> = {};
    const statuses = new Map<number, number>();
    let opened = 0;
    for (const v of vectors()) {
      const day = today();
      const seen = await observe(where, token, v);
      const status = (seen.response as {status?: number}).status ?? 0;
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
      if (seen.opened !== null) opened += 1;
      observed[v.name] = JSON.parse(JSON.stringify(seen).replaceAll(day, '<today>'));
    }
    for (const status of [200, 400, 401, 405, 413, 500, 503]) assert.ok(statuses.has(status), `a ${status} was seen`);
    assert.ok(opened >= 10, `the opener ran for ${opened} vectors`);
    if (WRITE) {
      fs.writeFileSync(GOLDEN, `${JSON.stringify(observed, null, 1)}\n`);
      return;
    }
    const recorded = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(observed), Object.keys(recorded), 'the requests are the recorded ones');
    const failures = Object.keys(recorded).filter(label => !isDeepStrictEqual(observed[label], recorded[label]))
      .map(label => `${label}:\n  recorded ${JSON.stringify(recorded[label]).slice(0, 1500)}\n  mesh-web ${JSON.stringify(observed[label]).slice(0, 1500)}`);
    assert.deepEqual(failures, [], failures.join('\n'));
  } finally {
    if (started) await stopServer(started.child);
    removeScratch(where.scratch.scratch);
  }
});

test('native upload preserves the file and cleanup guarantees', {timeout: 60_000}, async () => {
  const where = await prepare('front-upload-native-');
  const token = 'm'.repeat(40);
  let mesh: Front | undefined;
  try {
    fs.writeFileSync(path.join(where.scratch.confDir, 'token'), `${token}\n`, {mode: 0o600});
    fs.writeFileSync(path.join(where.scratch.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    mesh = await startFront(where.scratch.env, where.scratch.port);

    const upload = async (name: string | null, body: string) => {
      const query = name === null ? '' : `?${new URLSearchParams({name})}`;
      const request = requestOf({name: 'upload', path: `/api/upload${query}`, body}, token);
      return parseResponse((await exchange(where.scratch.port, request)).data);
    };
    const stored = async (name: string | null, body: string, expected: string) => {
      const result = await upload(name, body);
      assert.equal(result.status, 200);
      const file = (JSON.parse(result.body.toString('utf8')) as {path: string}).path;
      assert.equal(path.basename(file), expected);
      assert.equal(path.dirname(path.dirname(file)), where.uploads);
      assert.match(path.basename(path.dirname(file)), /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(fs.readFileSync(file, 'utf8'), body);
      return file;
    };
    const reset = () => fs.rmSync(where.uploads, {recursive: true, force: true});

    const names = [
      ['../../x', 'x'], ['../../etc/passwd', 'passwd'], ['.bashrc', 'bashrc'],
      ['..hidden.', 'hidden'], ['café 😀.txt', 'café_.txt'], ['a b;c$(rm).txt', 'a_b_c_rm_.txt'],
      ['', 'file'], ['...', 'file'], ['/', 'file'], [null, 'file'],
    ] as const;
    for (const [name, expected] of names) {
      reset();
      await stored(name, 'payload', expected);
    }

    reset();
    const first = await stored('shot.png', '1', 'shot.png');
    const second = await stored('shot.png', '2', 'shot-2.png');
    const third = await stored('shot.png', '3', 'shot-3.png');
    assert.deepEqual([first, second, third].map(file => fs.readFileSync(file, 'utf8')), ['1', '2', '3']);
    await stored('notes', 'a', 'notes');
    await stored('notes', 'b', 'notes-2');

    reset();
    assert.equal((await upload('empty.txt', '')).status, 400);
    assert.deepEqual(tree(where.uploads, where.scratch.scratch).filter(entry => entry.startsWith('F ')), []);

    fs.mkdirSync(where.uploads, {recursive: true});
    fs.mkdirSync(path.join(where.outside, 'old'));
    const kept = path.join(where.outside, 'old', 'keep.txt');
    fs.writeFileSync(kept, 'keep');
    fs.utimesSync(path.dirname(kept), 0, 0);
    fs.symlinkSync(path.dirname(kept), path.join(where.uploads, '2000-01-01'));
    oldDay(where, '2000-01-02', 20, dir => fs.mkdirSync(path.join(dir, 'sub')));
    await stored('y.txt', 'y', 'y.txt');
    assert.equal(fs.readFileSync(kept, 'utf8'), 'keep');
  } finally {
    await mesh?.stop();
    removeScratch(where.scratch.scratch);
  }
});

test('the Unicode tables of the file routes are Python 3.12\'s', {timeout: 300_000}, () => {
  const golden = new Golden('web-front-files-unicode');
  let call = 0;
  const python = (code: string, input?: string): string => golden.value(`answer ${call++}`, () => {
    const run = spawnSync(PYTHON, ['-I', '-c', code], {encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024});
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  });
  const probe = (mode: string, input?: string): string => {
    const run = spawnSync(PROBE, [mode], {encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024});
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  assert.equal(python('import sys, unicodedata; print(sys.version_info[:2] == (3, 12), unicodedata.unidata_version)'),
    'True 15.0.0\n', 'the oracle is Python 3.12 (Unicode 15.0)');
  const word = python(`
import re
w, start = re.compile(r"\\w"), None
for c in range(0x110001):
    ok = c <= 0x10FFFF and not 0xD800 <= c <= 0xDFFF and w.match(chr(c)) is not None
    if ok and start is None: start = c
    if not ok and start is not None: print(start, c - 1); start = None
`);
  assert.equal(probe('word'), word, 'Python 3.12\'s \\w');
  const netloc = python(`
import unicodedata
for c in range(0x80, 0x110000):
    if not 0xD800 <= c <= 0xDFFF and any(d in unicodedata.normalize("NFKC", chr(c)) for d in "/?#@:"): print(c)
`);
  assert.equal(probe('netloc'), netloc, 'the characters urlsplit refuses in a network location');
  // the file-name rule on names of every kind of character
  const names = ['a.txt', '../x', '...', '._x_.', 'a  b', 'é́', '\u{1F600}', 'Ᲊ', 'x�y', '²Ⅷ',
    'a/b/.', '/', '.', '', 'name.tar.gz', '٠۱०', 'ǅ', 'ʰ', '〇'];
  const lines = names.join('\n') + '\n';
  const expected = python(`
import re, sys
from pathlib import Path
for line in sys.stdin.read().split("\\n")[:-1]:
    print(re.sub(r"[^\\w.@+-]+", "_", Path(line).name).strip("._") or "file")
`, lines);
  assert.equal(probe('sanitize', lines), expected);
});
