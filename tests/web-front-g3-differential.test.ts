// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Group G3 (the documents viewer) answered by mesh-web itself (ocaml/web/g3_routes.ml) against server.py:
// every request goes to server.py on its port and to mesh-web, and must get the same status, fields and
// body, byte for byte. mesh-web is
// the deployed pair's (MESH_WEB_CMD, the production composition), with server.py behind it (MESH_FRONT=1,
// MESH_FRONT_OWNS_STATE=1) binding only the routes mesh-web forwards: a request mesh-web forwarded by mistake would
// get a 404 there, so an equal answer to an admitted request proves the front answered it (an admission refusal
// would read the same from either process).
//
// The documents live in one folder under /tmp that both servers see at the same path (a capability's MAC
// covers the absolute path): links minted here, by server.py or by the front open the same files on both.
// What changes from one answer to the next is replaced after it is checked: the expiry and MAC of an issued
// link (the MAC is recomputed here), and the nonce of a page (the same in its policy and its body).
import assert from 'node:assert/strict';
import {type ChildProcess, execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, fakePtyHost, parseResponse, startBackendPython, startFront, type Front, type Parsed} from './web-front-lib.ts';
import {assertBackendBehind, startRealPair} from './web-front-real-pair-lib.ts';

const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';
const NONCE = 'ab'.repeat(16);

type Auth = 'none' | 'bearer' | 'cookie' | 'forged-cookie' | 'session-token' | 'wrong-bearer';
type Vector = {name: string; method: string; path: string; auth: Auth; body?: Buffer | string;
  contentType?: string; origin?: string; headers?: string[]};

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
    case 'wrong-bearer': return 'Authorization: Bearer nope\r\n';
    case 'forged-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    case 'session-token': return `Authorization: MeshSession ${sessionToken(token)}\r\n`;
  }
}

function requestOf(v: Vector, token: string): Buffer {
  const body = v.body === undefined ? undefined : Buffer.isBuffer(v.body) ? v.body : Buffer.from(v.body, 'utf8');
  const head = `${v.method} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth, token)}` +
    (v.origin ? `Origin: ${v.origin}\r\n` : '') + (v.contentType ? `Content-Type: ${v.contentType}\r\n` : '') +
    (v.headers ?? []).map(h => `${h}\r\n`).join('') +
    (body ? `Content-Length: ${body.length}\r\n` : '') + 'Connection: close\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body ?? Buffer.alloc(0)]);
}

// view._mac: HMAC(VIEW_KEY, "view2\0<mode>\0<exp>\0<scope>")[:32], VIEW_KEY = HMAC(token, "session-mesh/view/v2")
function mac(token: string, mode: string, exp: number, scope: string): string {
  const key = crypto.createHmac('sha256', token).update('session-mesh/view/v2').digest();
  return crypto.createHmac('sha256', key).update(`view2\0${mode}\0${exp}\0${scope}`).digest('hex').slice(0, 32);
}

const encode = (p: string): string => p.split('/').map(encodeURIComponent).join('/');

/** An issued link's expiry and MAC, checked then replaced; a page's nonce, replaced in its policy and body. */
function normalise(token: string, status: number, headers: [string, string][], body: Buffer,
  where: Scratch): {status: number; headers: [string, string][]; body: string} {
  let text = body.toString('latin1');
  const policy = headers.find(([n]) => n === 'content-security-policy')?.[1];
  const nonce = policy ? /'nonce-([A-Za-z0-9_-]+)'/.exec(policy)?.[1] : undefined;
  let fields = headers.filter(([n]) => !VOLATILE.has(n));
  if (nonce) {
    text = text.replaceAll(nonce, '<nonce>');
    fields = fields.map(([n, v]) => [n, v.replaceAll(nonce, '<nonce>')]);
  }
  text = text.replace(/\/view\/v2\.([fd])\.(\d{10})\.([0-9a-f]{32})([^"]*)/g, (all, mode, exp, given, rest) => {
    const target = decodeURIComponent(JSON.parse(`"${rest}"`));
    const scope = mode === 'f' ? target : path.dirname(target);
    return mac(token, mode, Number(exp), scope) === given ? `/view/v2.${mode}.<exp>.<mac>${rest}` : all;
  });
  text = text.replaceAll(where.scratch, '<scratch>');
  fields.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status, headers: fields, body: text};
}

function write(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}

/** The documents both servers read, at one path, with fixed modification times. */
function documents(): string {
  const docs = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-g3-docs-')));
  write(path.join(docs, 'readme.md'), '# Title\n\nSome *text* </script> <!-- and {{src}}\n');
  write(path.join(docs, 'page.html'), '<!doctype html><html><head><title>p</title></head><body>page</body></html>\n');
  write(path.join(docs, 'bare.htm'), '  <!-- c --><p>no prologue</p>\n');
  write(path.join(docs, 'utf16.html'), Buffer.from('\xff\xfe<\0h\0', 'latin1'));
  write(path.join(docs, 'code.py'), 'print("hello é")\n');
  write(path.join(docs, 'binary.py'), Buffer.from('print(1)\0\x01\x02', 'latin1'));
  write(path.join(docs, 'change.diff'), '--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y </script>\n');
  write(path.join(docs, 'nul.patch'), Buffer.from('--- a\n\0\n', 'latin1'));
  write(path.join(docs, 'pic.png'), Buffer.from('\x89PNG\r\n\x1a\nfake', 'latin1'));
  write(path.join(docs, 'data.json'), '{"a": [1, 2, 3], "b": "0123456789"}\n');
  write(path.join(docs, 'notes.txt'), 'plain text\n');
  write(path.join(docs, 'picture.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>\n');
  write(path.join(docs, 'latin1.md'), Buffer.from('caf\xe9\n', 'latin1'));
  write(path.join(docs, 'sub', 'note.md'), '# Note\n');
  write(path.join(docs, 'sub', 'deeper', 'deepest', 'far.html'), '<p>far</p>\n');
  write(path.join(docs, 'sub', 'deeper', 'near.html'), '<p>near</p>\n');
  write(path.join(docs, '.hidden', 'x.svg'), '<svg/>\n');
  write(path.join(docs, 'site', 'index.html'), '<p>index</p>\n');
  write(path.join(docs, 'scoped.html'), '<p>opened by a session</p>\n');
  write(path.join(docs, 'Makefile'), 'all:\n\ttrue\n');
  write(path.join(docs, 'name with space.md'), '# spaced\n');
  write(path.join(docs, 'traps', 'alias', '.credentials.json'), '{"secret": "never"}\n');
  write(path.join(docs, 'traps', 'alias', 'auth.json'), '{"secret": "never"}\n');
  write(path.join(docs, 'traps', 'alias', 'plain.md'), '# not a login file\n');
  fs.symlinkSync(path.join(docs, 'traps', 'alias', '.credentials.json'), path.join(docs, 'traps', 'link-cred.md'));
  fs.symlinkSync('/etc/hostname', path.join(docs, 'traps', 'outside.md'));
  fs.symlinkSync(path.join(docs, 'readme.md'), path.join(docs, 'traps', 'link-readme.md'));
  fs.symlinkSync('loop-b', path.join(docs, 'traps', 'loop-a'));
  fs.symlinkSync('loop-a', path.join(docs, 'traps', 'loop-b'));
  const fixed = new Date('2026-01-02T03:04:05.678Z');
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      fs.utimesSync(full, fixed, fixed);
    }
  };
  walk(docs);
  fs.utimesSync(docs, fixed, fixed);
  return docs;
}

function vectors(docs: string, token: string): Vector[] {
  const json = 'application/json';
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const fcap = (p: string, e = exp): string => `v2.f.${e}.${mac(token, 'f', e, p)}`;
  const dcap = (p: string, e = exp): string => `v2.d.${e}.${mac(token, 'd', e, p)}`;
  const view = (cap: string, p: string, query = ''): string => `/view/${cap}${encode(p)}${query}`;
  const file = (name: string): string => path.join(docs, name);
  const get = (name: string, p: string, headers: string[] = [], method = 'GET'): Vector =>
    ({name, method, path: p, auth: 'none', headers});
  const viewOf = (name: string, f: string, query = '', headers: string[] = []): Vector =>
    get(name, view(fcap(file(f)), file(f), query), headers);
  const api = (name: string, route: string, body: unknown, auth: Auth = 'bearer', extra: Partial<Vector> = {}): Vector =>
    ({name, method: 'POST', path: route, auth, contentType: json,
      body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), ...extra});
  const etag = (f: string): string => {
    const st = fs.statSync(file(f), {bigint: true});
    return `"${st.mtimeNs.toString(16)}-${st.size.toString(16)}"`;
  };
  return [
    // POST /api/view
    api('view: markdown, directory scope', '/api/view', {target: file('readme.md')}),
    api('view: html', '/api/view', {target: file('page.html')}),
    api('view: svg under a dot folder is file-scoped', '/api/view', {target: file('.hidden/x.svg')}),
    api('view: a text file', '/api/view', {target: file('notes.txt')}),
    api('view: relative to base', '/api/view', {target: 'readme.md', base: docs}),
    api('view: relative to bases', '/api/view', {target: 'note.md', bases: [file('sub')]}),
    api('view: base and bases', '/api/view', {target: 'sub/note.md', base: '/nowhere', bases: [docs]}),
    api('view: a folder is its index', '/api/view', {target: file('site')}),
    api('view: traversal folded', '/api/view', {target: file('sub/../readme.md')}),
    api('view: a name with a space', '/api/view', {target: file('name with space.md')}),
    api('view: missing', '/api/view', {target: file('missing.md')}),
    api('view: web page', '/api/view', {target: 'https://example.com/'}),
    api('view: web page, upper case', '/api/view', {target: 'HTTP://example.com/'}),
    api('view: target not a string', '/api/view', {target: 5}),
    api('view: no target', '/api/view', {}),
    api('view: empty target', '/api/view', {target: ''}),
    api('view: NUL in target', '/api/view', {target: `${docs}/a\u0000b`}),
    api('view: target too long', '/api/view', {target: '/' + 'a'.repeat(4096)}),
    api('view: bases not a list', '/api/view', {target: 'readme.md', bases: docs}),
    api('view: account login file', '/api/view', {target: file('traps/alias/.credentials.json')}),
    api('view: account login file, codex', '/api/view', {target: file('traps/alias/auth.json')}),
    api('view: next to a login file', '/api/view', {target: file('traps/alias/plain.md')}),
    api('view: link to a login file', '/api/view', {target: file('traps/link-cred.md')}),
    api('view: link out of the roots', '/api/view', {target: file('traps/outside.md')}),
    api('view: link inside', '/api/view', {target: file('traps/link-readme.md')}),
    api('view: link loop', '/api/view', {target: file('traps/loop-a')}),
    api('view: outside the roots', '/api/view', {target: '/etc/hostname'}),
    api('view: session-opened is file-scoped', '/api/view', {target: file('scoped.html')}),
    api('view: duplicate key, last wins', '/api/view', `{"target": "/nowhere", "target": ${JSON.stringify(file('page.html'))}}`),
    api('view: not an object', '/api/view', '[1]'),
    api('view: malformed', '/api/view', '{"target":'),
    api('view: empty body', '/api/view', ''),
    api('view: not UTF-8', '/api/view', Buffer.from('{"target": "\xff"}', 'latin1')),
    api('view: 1 MiB', '/api/view', `{"target": ${JSON.stringify(file('readme.md'))}${' '.repeat(1024 * 1024 - 13 - JSON.stringify(file('readme.md')).length)}}`),
    api('view: over 1 MiB', '/api/view', ' '.repeat(1024 * 1024 + 1)),
    api('view: by the browser', '/api/view', {target: file('readme.md')}, 'cookie'),
    api('view: no credential', '/api/view', {target: file('readme.md')}, 'none'),
    api('view: forged cookie', '/api/view', {target: file('readme.md')}, 'forged-cookie'),
    api('view: wrong bearer', '/api/view', {target: file('readme.md')}, 'wrong-bearer'),
    api('view: session token', '/api/view', {target: file('readme.md')}, 'session-token'),
    api('view: foreign origin', '/api/view', {target: file('readme.md')}, 'cookie', {origin: 'https://evil.test'}),
    api('view: same origin', '/api/view', {target: file('readme.md')}, 'cookie', {origin: `http://${HOST}`}),
    api('view: no content type', '/api/view', {target: file('readme.md')}, 'bearer', {contentType: undefined}),
    {name: 'view: GET', method: 'GET', path: '/api/view', auth: 'bearer'},
    // POST /api/ls
    api('ls: the folder', '/api/ls', {path: docs}),
    api('ls: a sub-folder', '/api/ls', {path: file('sub')}),
    api('ls: relative to base', '/api/ls', {path: 'sub', base: docs}),
    api('ls: relative to bases', '/api/ls', {path: 'deeper', bases: ['/nowhere', file('sub')]}),
    api('ls: a file', '/api/ls', {path: file('readme.md')}),
    api('ls: missing', '/api/ls', {path: file('missing')}),
    api('ls: outside the roots', '/api/ls', {path: '/etc'}),
    api('ls: the root of a view', '/api/ls', {path: '/tmp/../tmp/..'}),
    api('ls: no path', '/api/ls', {}),
    api('ls: path not a string', '/api/ls', {path: 1}),
    api('ls: NUL', '/api/ls', {path: 'a\u0000'}),
    api('ls: not an object', '/api/ls', '"x"'),
    api('ls: malformed', '/api/ls', '{'),
    api('ls: over 1 MiB', '/api/ls', ' '.repeat(1024 * 1024 + 1)),
    api('ls: session token', '/api/ls', {path: docs}, 'session-token'),
    api('ls: no credential', '/api/ls', {path: docs}, 'none'),
    api('ls: foreign origin', '/api/ls', {path: docs}, 'cookie', {origin: 'https://evil.test'}),
    // GET /view
    viewOf('view page: markdown', 'readme.md'),
    viewOf('view page: markdown raw', 'readme.md', '?raw=1'),
    viewOf('view page: markdown source', 'readme.md', '?source'),
    viewOf('view page: markdown source as a script', 'readme.md', '?source', ['Sec-Fetch-Dest: script']),
    viewOf('view page: markdown not UTF-8', 'latin1.md'),
    viewOf('view page: code', 'code.py'),
    viewOf('view page: code in a frame', 'code.py', '', ['Sec-Fetch-Dest: iframe']),
    viewOf('view page: code as a script', 'code.py', '', ['Sec-Fetch-Dest: script']),
    viewOf('view page: code raw', 'code.py', '?raw'),
    viewOf('view page: binary code', 'binary.py'),
    viewOf('view page: a Makefile', 'Makefile'),
    viewOf('view page: diff', 'change.diff'),
    viewOf('view page: diff raw', 'change.diff', '?raw=1'),
    viewOf('view page: text as an image', 'notes.txt', '', ['Sec-Fetch-Dest: image']),
    viewOf('view page: patch with NUL', 'nul.patch'),
    viewOf('view page: html', 'page.html'),
    viewOf('view page: html in a frame', 'page.html', '', ['Sec-Fetch-Dest: iframe']),
    viewOf('view page: html in a frame with a range', 'page.html', '', ['Sec-Fetch-Dest: iframe', 'Range: bytes=0-3']),
    viewOf('view page: fragment in a frame', 'bare.htm', '', ['Sec-Fetch-Dest: frame']),
    viewOf('view page: UTF-16 in a frame', 'utf16.html', '', ['Sec-Fetch-Dest: iframe']),
    viewOf('view page: html static', 'page.html', '?static=1'),
    viewOf('view page: html source', 'page.html', '?a=1&source=&b'),
    viewOf('view page: svg', 'picture.svg'),
    viewOf('view page: svg static', 'picture.svg', '?%73tatic'),
    viewOf('view page: png', 'pic.png'),
    viewOf('view page: json', 'data.json'),
    viewOf('view page: text', 'notes.txt'),
    viewOf('view page: a range', 'pic.png', '', ['Range: bytes=2-9']),
    viewOf('view page: a tail range', 'pic.png', '', ['Range: bytes=-5']),
    viewOf('view page: a range of a text', 'notes.txt', '', ['Sec-Fetch-Dest: image', 'Range: bytes=0-']),
    viewOf('view page: a range of a json file', 'data.json', '', ['Sec-Fetch-Dest: script', 'Range: bytes=1-2']),
    viewOf('view page: an unsatisfiable range', 'pic.png', '', ['Range: bytes=900-']),
    viewOf('view page: if-none-match', 'pic.png', '', [`If-None-Match: ${etag('pic.png')}`]),
    viewOf('view page: if-none-match, other tag', 'pic.png', '', ['If-None-Match: "x", W/"y"']),
    viewOf('view page: if-range, old date', 'pic.png', '', ['Range: bytes=0-1', 'If-Range: Thu, 01 Jan 2026 00:00:00 GMT']),
    viewOf('view page: if-match fails', 'pic.png', '', ['If-Match: "nope"']),
    viewOf('view page: if-unmodified-since fails', 'pic.png', '', ['If-Unmodified-Since: Thu, 01 Jan 2026 00:00:00 GMT']),
    viewOf('view page: if-modified-since', 'pic.png', '', ['If-Modified-Since: Fri, 02 Jan 2026 03:04:06 GMT']),
    viewOf('view page: modified since', 'pic.png', '', ['If-Modified-Since: Thu, 01 Jan 2026 00:00:00 GMT']),
    viewOf('view page: compressed asked', 'pic.png', '', ['Accept-Encoding: gzip, br']),
    viewOf('view page: markdown raw, HEAD-less range', 'readme.md', '?raw', ['Range: bytes=3-5']),
    viewOf('view page: a spaced name', 'name with space.md'),
    get('view page: HEAD markdown', view(fcap(file('readme.md')), file('readme.md')), [], 'HEAD'),
    get('view page: HEAD json', view(fcap(file('data.json')), file('data.json')), [], 'HEAD'),
    get('view page: HEAD refused', view('v2.f.1.' + '0'.repeat(32), file('data.json')), [], 'HEAD'),
    get('view page: directory capability', view(dcap(docs), file('page.html'))),
    get('view page: directory capability, one down', view(dcap(docs), file('sub/note.md'))),
    get('view page: directory capability, two down', view(dcap(docs), file('sub/deeper/near.html'))),
    get('view page: directory capability, three down', view(dcap(docs), file('sub/deeper/deepest/far.html'))),
    get('view page: directory capability, from a parent', view(dcap(file('sub')), file('sub/deeper/near.html'))),
    get('view page: directory capability, dot folder', view(dcap(docs), file('.hidden/x.svg'))),
    get('view page: directory capability on a root', view(dcap('/tmp'), file('readme.md'))),
    get('view page: a folder through its index', view(fcap(file('site/index.html')), file('site'))),
    get('view page: a folder capability', view(fcap(file('site')), file('site'))),
    get('view page: capability for another file', view(fcap(file('page.html')), file('readme.md'))),
    get('view page: file capability as directory', view(fcap(docs).replace('v2.f.', 'v2.d.'), file('readme.md'))),
    get('view page: expired', view(fcap(file('readme.md'), 1_000_000_000), file('readme.md'))),
    get('view page: forged MAC', view(`v2.f.${exp}.${'0'.repeat(32)}`, file('readme.md'))),
    get('view page: upper-case MAC', view(fcap(file('readme.md')).toUpperCase().replace('V2.F.', 'v2.f.'), file('readme.md'))),
    get('view page: leading zero expiry', view(`v2.f.0${exp}.${mac(token, 'f', exp, file('readme.md'))}`, file('readme.md'))),
    get('view page: v1', view(`v1.f.${exp}.${mac(token, 'f', exp, file('readme.md'))}`, file('readme.md'))),
    get('view page: no capability', `/view/${encode(file('readme.md'))}`),
    get('view page: empty', '/view/'),
    get('view page: capability only', `/view/${fcap('/')}`),
    get('view page: traversal folded', view(fcap(file('readme.md')), file('sub') + '/../readme.md')),
    get('view page: encoded traversal', `/view/${fcap(file('readme.md'))}${encode(file('sub'))}/%2e%2e/readme.md`),
    get('view page: encoded slash', `/view/${fcap(file('readme.md'))}${encode(docs)}%2Freadme.md`),
    get('view page: double encoded', `/view/${fcap(file('readme.md'))}${encode(docs)}/readme%252Emd`),
    get('view page: doubled slashes', `/view/${fcap(file('readme.md'))}/${encode(docs)}//readme.md`),
    get('view page: login file', view(fcap(file('traps/alias/.credentials.json')), file('traps/alias/.credentials.json'))),
    get('view page: login file under a directory capability', view(dcap(file('traps/alias')), file('traps/alias/auth.json'))),
    get('view page: next to a login file', view(dcap(file('traps/alias')), file('traps/alias/plain.md'))),
    get('view page: link to a login file', view(fcap(file('traps/link-cred.md')), file('traps/link-cred.md'))),
    get('view page: link to a login file, resolved capability', view(fcap(file('traps/alias/.credentials.json')), file('traps/link-cred.md'))),
    get('view page: link out of the roots', view(fcap('/etc/hostname'), file('traps/outside.md'))),
    get('view page: link inside', view(fcap(file('readme.md')), file('traps/link-readme.md'))),
    get('view page: link inside, link capability', view(fcap(file('traps/link-readme.md')), file('traps/link-readme.md'))),
    get('view page: link loop', view(fcap(file('traps/loop-a')), file('traps/loop-a'))),
    get('view page: a FIFO', view(fcap(file('traps/fifo')), file('traps/fifo'))),
    get('view page: outside the roots', view(fcap('/etc/hostname'), '/etc/hostname')),
    get('view page: missing', view(fcap(file('missing.md')), file('missing.md'))),
    {...viewOf('view page: with the owner cookie', 'readme.md'), auth: 'cookie'},
    {...viewOf('view page: with a wrong bearer', 'readme.md'), auth: 'wrong-bearer'},
    {...viewOf('view page: foreign origin', 'readme.md'), origin: 'https://evil.test'},
    {...viewOf('view page: POST', 'readme.md'), method: 'POST'},
    // the renderer's libraries
    get('viewlib: vendored', '/viewlib/marked.min.js'),
    get('viewlib: own', '/viewlib/diff-view.js'),
    get('viewlib: HEAD', '/viewlib/purify.min.js', [], 'HEAD'),
    get('viewlib: unknown', '/viewlib/app.js'),
    get('viewlib: not a library', '/viewlib/..'),
    get('viewlib: encoded slash', '/viewlib/vendor%2Fmarked.min.js'),
    get('viewlib: gzip asked', '/viewlib/mermaid.min.js', ['Accept-Encoding: gzip']),
    get('viewlib: if-none-match', '/viewlib/highlight.min.js', ['If-None-Match: *']),
    get('viewlib: monaco loader', '/viewlib/monaco/vs/loader.js'),
    get('viewlib: monaco range', '/viewlib/monaco/vs/loader.js', ['Range: bytes=0-15']),
    get('viewlib: monaco missing', '/viewlib/monaco/vs/nope.js'),
    get('viewlib: monaco folder', '/viewlib/monaco/vs'),
    get('viewlib: monaco traversal', '/viewlib/monaco/../../app.js'),
    get('viewlib: monaco encoded traversal', '/viewlib/monaco/vs/%2e%2e/%2e%2e/%2e%2e/app.js'),
    get('viewlib: monaco absolute', '/viewlib/monaco//etc/hostname'),
    get('viewlib: monaco POST', '/viewlib/monaco/vs/loader.js', [], 'POST'),
  ];
}

async function checkCodeviewSubresources(front: Scratch, token: string, docs: string): Promise<void> {
  const rep = path.join(docs, 'rep');
  const page = path.join(rep, 'index.html');
  const stylesheet = 'body{color:red}';
  const script = 'console.log(1)';
  write(page, '<link rel=stylesheet href="style.css"><script src="app.js"></script>');
  write(path.join(rep, 'style.css'), stylesheet);
  write(path.join(rep, 'app.js'), script);

  const request = async (v: Vector): Promise<Parsed> =>
    parseResponse((await exchange(front.port, requestOf(v, token), {quiet: 3000})).data);
  const minted = await request({name: 'Codeview subresources', method: 'POST', path: '/api/view', auth: 'bearer',
    contentType: 'application/json', body: JSON.stringify({target: page})});
  assert.equal(minted.status, 200);
  const {url} = JSON.parse(minted.body.toString('utf8'));
  assert.match(url, /^\/view\/.+\/rep\/index\.html$/);
  const base = url.slice(0, url.lastIndexOf('/'));

  const asset = async (file: string, dest: string, contentType: RegExp): Promise<string> => {
    const response = await request({name: `${dest} ${file}`, method: 'GET', path: `${base}/${file}`, auth: 'none',
      headers: [`Sec-Fetch-Dest: ${dest}`]});
    assert.equal(response.status, 200, `${dest} ${file}`);
    const type = response.headers.find(([name]) => name === 'content-type')?.[1] ?? '';
    assert.match(type, contentType, `${dest} ${file}`);
    return response.body.toString('utf8');
  };
  assert.equal(await asset('style.css', 'style', /^text\/css(?:;|$)/), stylesheet);
  assert.equal(await asset('app.js', 'script', /^(?:text|application)\/javascript(?:;|$)/), script);
  assert.match(await asset('app.js', 'iframe', /^text\/html(?:;|$)/), /id="src"/);
}

type Observed = {status: number; headers: [string, string][]; body: string} | string;

async function observe(where: Scratch, token: string, v: Vector): Promise<Observed> {
  const {data} = await exchange(where.port, requestOf(v, token), {quiet: 3000});
  try {
    const parsed = parseResponse(data, v.method === 'HEAD');
    return normalise(token, parsed.status, parsed.headers, parsed.body, where);
  } catch (error) { return `unparsed (${(error as Error).message}): ${JSON.stringify(data.toString('latin1').slice(0, 200))}`; }
}

// mesh-platform: records its arguments and environment, then answers what ./mode names
function fakePlatform(directory: string, docs: string): string {
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const script = path.join(directory, 'mesh-platform');
  const answers: Record<string, string> = {
    refuse: `printf '%s\\n' '{"error":"refused"}'; exit 1`,
    alias: `printf '%s\\n' '${JSON.stringify({accounts: [{id: 'work', label: 'Work',
      claude_config_dir: path.join(docs, 'traps', 'declared'), codex_home: null}]})}'; exit 0`,
    native: `printf '%s\\n' '${JSON.stringify({accounts: [], protected_roots: [path.join(docs, 'traps', 'native-root')],
      launch_profiles: []})}'; exit 0`,
  };
  const cases = Object.entries(answers).map(([mode, action]) => `  ${mode}) ${action};;`).join('\n');
  fs.writeFileSync(script, `#!/bin/sh\nd='${directory}'\nprintf '%s\\n' "$@" > "$d/argv"\nenv | LC_ALL=C sort > "$d/env"\n`
    + `case "$(cat "$d/mode")" in\n${cases}\nesac\nexit 3\n`, {mode: 0o700});
  fs.writeFileSync(path.join(directory, 'mode'), 'refuse');
  return script;
}

/** Each request in turn on one connection, the next written once the previous response is complete. */
function conversation(port: number, requests: Buffer[], heads: boolean[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let at = 0;
    let next = 0;
    const socket = net.connect({host: '127.0.0.1', port}, () => { socket.write(requests[next++]!); });
    const timer = setTimeout(() => { socket.destroy(); resolve(data); }, 10_000);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      let parsed: Parsed | undefined;
      try { parsed = parseResponse(data.subarray(at), heads[next - 1]); } catch { return; }
      at = data.length - parsed.rest.length;
      if (next < requests.length) socket.write(requests[next++]!);
    });
    socket.on('end', () => { clearTimeout(timer); resolve(data); });
    socket.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') { clearTimeout(timer); resolve(data); } else reject(error);
    });
  });
}

/** Every response in `data`, one after the other. */
function responses(data: Buffer, heads: boolean[]): Parsed[] {
  const out: Parsed[] = [];
  let rest = data;
  while (rest.length > 0) {
    const parsed = parseResponse(rest, heads[out.length]);
    out.push(parsed);
    rest = parsed.rest;
  }
  return out;
}

const keepAlive = (request: Buffer): Buffer => Buffer.from(request.toString('latin1').replace('Connection: close\r\n', ''), 'latin1');

async function checkCodeviewSizeCases(front: Scratch, token: string, docs: string): Promise<void> {
  const request = async (v: Vector): Promise<Parsed> =>
    parseResponse((await exchange(front.port, requestOf(v, token), {quiet: 3000})).data);
  const mint = async (name: string, contents: Buffer): Promise<string> => {
    const target = path.join(docs, name);
    write(target, contents);
    const response = await request({name, method: 'POST', path: '/api/view', auth: 'bearer',
      contentType: 'application/json', body: JSON.stringify({target})});
    assert.equal(response.status, 200, `mint ${name}`);
    return JSON.parse(response.body.toString('utf8')).url;
  };
  const fetchView = async (url: string, type: RegExp): Promise<Buffer> => {
    const response = await request({name: url, method: 'GET', path: url, auth: 'none'});
    assert.equal(response.status, 200);
    assert.match(response.headers.find(([name]) => name === 'content-type')?.[1] ?? '', type);
    return response.body;
  };

  const cutoff = 4 * 1024 * 1024;
  const plain = /^text\/plain(?:;|$)/;
  const log = Buffer.concat([Buffer.alloc(cutoff + 10, 'x'), Buffer.from('TAIL_MARKER')]);
  const logUrl = await mint('big.log', log);
  for (const suffix of ['', '?raw=1']) {
    const streamed = await fetchView(logUrl + suffix, plain);
    assert.equal(streamed.length, log.length, `complete log ${suffix}`);
    assert.ok(streamed.equals(log), `unchanged log bytes ${suffix}`);
  }

  const markdown = Buffer.concat([Buffer.from('# x\n'), Buffer.alloc(cutoff + 10, 'y')]);
  const markdownUrl = await mint('big.md', markdown);
  assert.ok((await fetchView(markdownUrl, plain)).equals(markdown), 'large Markdown is streamed as plain text');

  const invalid = Buffer.alloc(100_000, 0xff);
  const invalidUrl = await mint('bad.py', invalid);
  const rendered = await fetchView(invalidUrl, /^text\/html(?:;|$)/);
  assert.ok(rendered.length < 400_000, `invalid UTF-8 produces a bounded editor page (${rendered.length} bytes)`);
  const source = /<script type="application\/json" id="src"[^>]*>([^<]*)<\/script>/.exec(rendered.toString('utf8'))?.[1];
  assert.ok(source, 'the editor source is present');
  const decoded = JSON.parse(source);
  assert.equal(typeof decoded, 'string');
  assert.equal(decoded.length, invalid.length);
  assert.match(decoded, /^\ufffd+$/u, 'the editor keeps one replacement character per invalid byte');
}

// Intended deviations from server.py: these vectors are not compared, the front's own answer is checked.
// A symbolic link loop is "not found" (404) natively (the /view link loop fix), where server.py may
// still answer an internal error (500), depending on its Python version.
const DEVIATIONS = new Map<string, number>([
  ['view: link loop', 404],
  ['view page: link loop', 404],
]);

async function compare(direct: Scratch, front: Scratch, token: string, vs: Vector[], failures: string[]): Promise<void> {
  for (const v of vs) {
    const deviation = DEVIATIONS.get(v.name);
    if (deviation !== undefined) {
      const actual = await observe(front, token, v);
      if (typeof actual === 'string' || actual.status !== deviation) failures.push(`${v.name}: front ${JSON.stringify(actual).slice(0, 900)}, expected ${deviation}`);
      continue;
    }
    const expected = await observe(direct, token, v);
    const actual = await observe(front, token, v);
    try { assert.deepEqual(actual, expected); }
    catch { failures.push(`${v.name}:\n  python ${JSON.stringify(expected).slice(0, 900)}\n  front  ${JSON.stringify(actual).slice(0, 900)}`); }
  }
}

test('mesh-web answers the G3 view routes as server.py does', {timeout: 300_000}, async () => {
  const direct = await scratchHome('front-g3-direct-');
  const front = await scratchHome('front-g3-native-');
  const docs = documents();
  let python: ChildProcess | undefined;
  let mesh: Front | undefined;
  try {
    const platforms = new Map<Scratch, string>();
    for (const where of [direct, front]) {
      const dir = path.join(where.scratch, 'platform');
      where.env.MESH_MESH_PLATFORM_CMD = fakePlatform(dir, docs);
      platforms.set(where, dir);
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      // the history of protected folders, and a document a session opened (file scope only), in Python's formats
      fs.writeFileSync(path.join(where.confDir, 'accounts-protected.json'), JSON.stringify([path.join(docs, 'traps', 'alias')]));
      fs.writeFileSync(path.join(where.confDir, 'session-opened-documents.json'),
        JSON.stringify({version: 1, all_until: 0, paths: {[path.join(docs, 'scoped.html')]: Date.now() / 1000 + 3600}}));
    }
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    fs.writeFileSync(path.join(front.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    mesh = await startRealPair(front);

    const refusalFixtures = path.join(front.home, 'view-refusals');
    write(path.join(refusalFixtures, 'present.txt'), 'fixture\n');
    const invalidCapability = `/view/v2.f.${Math.floor(Date.now() / 1000) + 3600}.${'a'.repeat(32)}`;
    const [firstRefusal, ...otherRefusals] = await Promise.all(['present.txt', 'absent.txt', 'missing/child.txt']
      .map(async name => {
        const target = invalidCapability + encode(path.join(refusalFixtures, name));
        const request = requestOf({name, method: 'GET', path: target, auth: 'none'}, token);
        const {status, body} = parseResponse((await exchange(front.port, request)).data);
        return {status, body};
      }));
    assert.equal(firstRefusal?.status, 403, 'the invalid capability is refused');
    for (const refusal of otherRefusals) {
      assert.deepEqual(refusal, firstRefusal, 'the refusal has the same status and body for each fixture');
    }

    execFileSync('mkfifo', [path.join(docs, 'traps', 'fifo')]);

    await assertBackendBehind(front.port, token);

    const inventory = fs.readFileSync(
      path.join(import.meta.dirname, '..', 'static', 'vendor', 'THIRD_PARTY.md'), 'utf8');
    const purifySection = inventory.split(/^## /m).find(section => section.startsWith('DOMPurify'));
    assert.ok(purifySection, 'the DOMPurify notice is recorded');
    const digest = /File sha256 `([0-9a-f]{64})`/.exec(purifySection)?.[1];
    assert.ok(digest, 'the DOMPurify notice records its digest');
    const purify = parseResponse((await exchange(front.port,
      `GET /viewlib/purify.min.js HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`)).data);
    assert.equal(purify.status, 200, 'the native viewer serves DOMPurify');
    assert.equal(crypto.createHash('sha256').update(purify.body).digest('hex'), digest,
      'the served DOMPurify bytes match THIRD_PARTY.md');

    const failures: string[] = [];
    const all = vectors(docs, token);
    await compare(direct, front, token, all, failures);
    await checkCodeviewSizeCases(front, token, docs);

    const markdown = path.join(front.home, 'nonce.md');
    write(markdown, '# Note\n');
    const markdownLink = parseResponse((await exchange(front.port, requestOf({name: 'mint Markdown nonce fixture',
      method: 'POST', path: '/api/view', auth: 'bearer', contentType: 'application/json',
      body: JSON.stringify({target: markdown})}, token))).data);
    assert.equal(markdownLink.status, 200);
    const {url: markdownUrl} = JSON.parse(markdownLink.body.toString('utf8')) as {url: string};
    assert.match(markdownUrl, /^\/view\//);
    const markdownRequest = requestOf({name: 'native Markdown nonce fixture', method: 'GET', path: markdownUrl, auth: 'none'}, token);
    const readNonce = async (): Promise<string> => {
      const {status, headers, body} = parseResponse((await exchange(front.port, markdownRequest)).data);
      assert.equal(status, 200);
      const policies = headers.filter(([name]) => name === 'content-security-policy');
      assert.equal(policies.length, 1, 'one enforced content security policy');
      const scriptSources = policies[0]![1].split(';').map(part => part.trim())
        .filter(part => /^script-src(?:\s|$)/i.test(part));
      assert.equal(scriptSources.length, 1, 'one script-src directive');
      const nonce = /^script-src 'nonce-([A-Za-z0-9_-]{16,})'$/.exec(scriptSources[0]!)?.[1];
      assert.ok(nonce, 'script-src permits only a nonce');

      const scripts = Array.from(body.toString('utf8').matchAll(/<script\b[^>]*>/gi), ([tag]) => tag);
      const executable = scripts.filter(tag => !/\stype\s*=\s*(["'])application\/json\1(?=\s|>)/i.test(tag));
      assert.ok(executable.length >= 5, 'the Markdown page has its library and renderer scripts');
      for (const tag of executable) {
        const tagNonces = Array.from(tag.matchAll(/\snonce\s*=\s*(?:"([^"]*)"|'([^']*)')(?=\s|>)/gi),
          ([, doubleQuoted, singleQuoted]) => doubleQuoted ?? singleQuoted);
        assert.deepEqual(tagNonces, [nonce], 'each executable Markdown script carries the response nonce');
      }
      return nonce;
    };
    assert.notEqual(await readNonce(), await readNonce(), 'each Markdown response has a fresh nonce');

    // several requests on one connection: in turn and pipelined, whatever framing each response has
    const byName = (name: string): Vector => all.find(v => v.name === name)!;
    const sequence = ['view page: html in a frame', 'view page: a range', 'view page: HEAD json', 'view page: if-none-match',
      'view: markdown, directory scope', 'viewlib: if-none-match', 'view page: markdown', 'view page: an unsatisfiable range',
      'view: over 1 MiB', 'ls: the folder'].map(byName);
    const heads = sequence.map(v => v.method === 'HEAD');
    let sequences = 0;
    for (const pipelined of [false, true]) {
      const requests = sequence.map((v, i) => i === sequence.length - 1 ? requestOf(v, token) : keepAlive(requestOf(v, token)));
      const run = async (where: Scratch): Promise<unknown> => {
        const data = pipelined ? (await exchange(where.port, Buffer.concat(requests), {quiet: 3000})).data
          : await conversation(where.port, requests, heads);
        try { return responses(data, heads).map(r => normalise(token, r.status, r.headers, r.body, where)); }
        catch (error) { return `unparsed (${(error as Error).message})`; }
      };
      const expected = await run(direct);
      const actual = await run(front);
      try { assert.deepEqual(actual, expected); sequences += 1; }
      catch { failures.push(`${pipelined ? 'pipelined' : 'in turn'}:\n  python ${JSON.stringify(expected).slice(0, 1500)}\n  front  ${JSON.stringify(actual).slice(0, 1500)}`); }
    }

    const mint = async (where: Scratch, target: string): Promise<{url: string; keeps_scroll: boolean}> => {
      const request: Vector = {name: `mint ${target}`, method: 'POST', path: '/api/view',
        auth: 'bearer', contentType: 'application/json', body: JSON.stringify({target: path.join(docs, target)})};
      const minted = parseResponse((await exchange(where.port, requestOf(request, token))).data);
      assert.equal(minted.status, 200, request.name);
      return JSON.parse(minted.body.toString('utf8'));
    };

    // a link minted by one server opens the same document on the other
    let crossed = 0;
    const targets: [name: string, keepsScroll?: boolean][] = [
      ['readme.md', true], ['page.html', false], ['sub/note.md'], ['scoped.html'], ['code.py', true],
    ];
    for (const [target, keepsScroll] of targets) {
      for (const [minter, other] of [[direct, front], [front, direct]] as const) {
        const {url, keeps_scroll} = await mint(minter, target);
        if (minter === front && keepsScroll !== undefined) assert.equal(keeps_scroll, keepsScroll, target);
        const v: Vector = {name: `cross ${target}`, method: 'GET', path: url, auth: 'none'};
        const a = await observe(minter, token, v);
        const b = await observe(other, token, v);
        try { assert.deepEqual(b, a); assert.equal((a as {status: number}).status, 200); crossed += 1; }
        catch { failures.push(`cross-mint ${target}:\n  minter ${JSON.stringify(a).slice(0, 600)}\n  other  ${JSON.stringify(b).slice(0, 600)}`); }
      }
    }

    write(path.join(docs, 'doc.pdf'), '%PDF-1.4\n');
    assert.equal((await mint(front, 'doc.pdf')).keeps_scroll, false, 'doc.pdf');
    write(path.join(docs, 'x.TS'), 'const answer: number = 42;\n');
    const {url} = await mint(front, 'x.TS');
    const editor = parseResponse((await exchange(front.port,
      requestOf({name: 'TypeScript editor', method: 'GET', path: url, auth: 'none'}, token))).data);
    assert.equal(editor.status, 200);
    assert.match(editor.headers.find(([name]) => name === 'content-type')?.[1] ?? '', /^text\/html(?:;|$)/);
    const markup = editor.body.toString('utf8');
    assert.match(markup, /\blanguage: "typescript"/);
    assert.match(markup, /\/viewlib\/monaco\/vs\/loader\.js\?v=0\.52\.2"/);
    assert.match(markup, /\burlArgs: "v=0\.52\.2"/);

    // stricter admission, before any route: a NUL or a raw byte outside visible ASCII in the path is a 400
    const readme = path.join(docs, 'readme.md');
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const nul = await Promise.all([direct, front].map(where => observe(where, token,
      {name: 'NUL', method: 'GET', auth: 'none', path: `/view/v2.f.${exp}.${mac(token, 'f', exp, readme)}${encode(readme)}%00`})));
    assert.equal((nul[0] as {status: number}).status, 403, 'server.py: 403 for a NUL in the path');
    assert.equal((nul[1] as {status: number}).status, 400, 'the front: 400 for a NUL in the path');
    await checkCodeviewSubresources(front, token, docs);

    // a document a session opens later: server.py records it; the front, reading the table, signs it file-scoped
    for (const where of [direct, front])
      fs.writeFileSync(path.join(where.confDir, 'session-opened-documents.json'),
        JSON.stringify({version: 1, all_until: 0, paths: {[path.join(docs, 'page.html')]: Date.now() / 1000 + 3600}}));
    const after: Vector = {name: 'view: html opened by a session since', method: 'POST', path: '/api/view', auth: 'bearer',
      contentType: 'application/json', body: JSON.stringify({target: path.join(docs, 'page.html')})};
    const frontAfter = await observe(front, token, after);
    assert.match(JSON.stringify(frontAfter), /\/view\/v2\.f\./, 'the front signs file scope for a document opened since');
    // an unreadable table file-scopes every document
    fs.writeFileSync(path.join(front.confDir, 'session-opened-documents.json'), '{"version": 2}');
    const unreadable = await observe(front, token, {...after, body: JSON.stringify({target: readme})});
    assert.match(JSON.stringify(unreadable), /\/view\/v2\.f\./, 'an unreadable table gives file scope only');
    assert.equal(fs.readFileSync(path.join(front.confDir, 'session-opened-documents.json'), 'utf8'), '{"version": 2}',
      'the front never writes the table');
    // back to what server.py holds in memory (it read its table at start)
    fs.writeFileSync(path.join(front.confDir, 'session-opened-documents.json'),
      JSON.stringify({version: 1, all_until: 0, paths: {[path.join(docs, 'scoped.html')]: Date.now() / 1000 + 3600}}));

    const viewOf = (name: string, file: string): Vector => ({name, method: 'GET', auth: 'none',
      path: `/view/v2.f.${exp}.${mac(token, 'f', exp, file)}${encode(file)}`});
    const describe = (name: string, file: string): Vector => ({name, method: 'POST', path: '/api/view', auth: 'bearer',
      contentType: 'application/json', body: JSON.stringify({target: file})});
    const programRuns = (): unknown => [direct, front].map(where => ['argv', 'env'].map(name => {
      try { return fs.readFileSync(path.join(platforms.get(where)!, name), 'latin1').replaceAll(where.scratch, '<scratch>'); }
      catch { return null; }
    }));
    const declared = path.join(docs, 'traps', 'declared');
    const nativeRoot = path.join(docs, 'traps', 'native-root');
    for (const dir of [declared, nativeRoot]) {
      write(path.join(dir, '.claude.json'), '{"secret": "never"}\n');
      write(path.join(dir, 'auth.json'), '{"secret": "never"}\n');
      write(path.join(dir, 'notes.md'), '# notes\n');
    }
    const phase = async (mode: string, file: string, content: string, vs: Vector[]): Promise<void> => {
      for (const where of [direct, front]) {
        fs.writeFileSync(path.join(platforms.get(where)!, 'mode'), mode);
        fs.writeFileSync(path.join(where.confDir, file), content);
      }
      await compare(direct, front, token, vs, failures);
      const [python, mine] = programRuns() as unknown[][];
      try { assert.deepEqual(mine, python); assert.notEqual(python![0], null); }
      catch { failures.push(`${mode}: the accounts program ran differently:\n  python ${JSON.stringify(python)}\n  front  ${JSON.stringify(mine)}`); }
    };
    // an alias declared in accounts.json: its login files are refused, the rest of its folder is served
    await phase('alias', 'accounts.json', '{}', [
      viewOf('alias: login file', path.join(declared, '.claude.json')),
      viewOf('alias: codex login file', path.join(declared, 'auth.json')),
      describe('alias: describe a login file', path.join(declared, '.claude.json')),
      viewOf('alias: next to the login files', path.join(declared, 'notes.md')),
    ]);
    // the native profile mode: the program's protected roots are refused
    await phase('native', 'backend-profiles.json', '{"version": 1}', [
      viewOf('native: a document', readme),
      viewOf('native: login file under a protected root', path.join(nativeRoot, 'auth.json')),
      describe('native: describe under a protected root', path.join(nativeRoot, 'notes.md')),
      viewOf('native: the earlier alias stays protected', path.join(declared, '.claude.json')),
    ]);
    // the native profile mode with a program that refuses: documents are not served (503), on both
    await phase('refuse', 'backend-profiles.json', '{"version": 1, "x": 1}', [
      viewOf('native mode refused: view page', readme),
      {name: 'native mode refused: forged view page', method: 'GET', auth: 'none', path: `/view/v2.f.${exp}.${'1'.repeat(32)}${encode(readme)}`},
      describe('native mode refused: describe', readme),
      {name: 'native mode refused: describe, not an object', method: 'POST', path: '/api/view', auth: 'bearer', body: '[]'},
      {name: 'native mode refused: listing', method: 'POST', path: '/api/ls', auth: 'bearer', body: JSON.stringify({path: docs})},
    ]);
    assert.deepEqual(failures, [], failures.join('\n'));
    assert.equal(crossed, 10);
    assert.equal(sequences, 2);
    console.log(`G3: ${all.length + 13} vectors, 2 ten-request connections and ${crossed} cross-minted links, 0 differ`);
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    removeScratch(direct.scratch);
    removeScratch(front.scratch);
    fs.rmSync(docs, {recursive: true, force: true});
  }
});

// The two processes together: server.py behind the front records a document a session opens (POST /api/open,
// forwarded); the front then signs it file-scoped (POST /api/view, native), as server.py alone does.
test('a document opened through server.py is file-scoped by the front', {timeout: 120_000}, async () => {
  const alone = await scratchHome('front-g3-alone-');
  const pair = await scratchHome('front-g3-pair-');
  const docs = documents();
  let python: ChildProcess | undefined;
  let backend: ChildProcess | undefined;
  let mesh: Front | undefined;
  const hosts: net.Server[] = [];
  try {
    const listing = [{name: 'agent1', created: 1_700_000_000.5, meta: {nonce: NONCE}}];
    for (const where of [alone, pair]) {
      fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
      hosts.push(await fakePtyHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock'), () => listing));
    }
    const started = await runServer(alone);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(alone.confDir, 'token'), 'utf8').trim();
    fs.writeFileSync(path.join(pair.confDir, 'token'), token + '\n', {mode: 0o600});
    backend = await startBackendPython(pair);
    mesh = await startFront(pair.env, pair.port);
    const steps: Vector[] = [
      {name: 'describe before', method: 'POST', path: '/api/view', auth: 'bearer', contentType: 'application/json',
        body: JSON.stringify({target: path.join(docs, 'page.html')})},
      {name: 'a session opens it', method: 'POST', path: '/api/open', auth: 'session-token', contentType: 'application/json',
        body: JSON.stringify({target: path.join(docs, 'page.html')})},
      {name: 'describe after', method: 'POST', path: '/api/view', auth: 'bearer', contentType: 'application/json',
        body: JSON.stringify({target: path.join(docs, 'page.html')})},
      {name: 'its neighbour', method: 'POST', path: '/api/view', auth: 'bearer', contentType: 'application/json',
        body: JSON.stringify({target: path.join(docs, 'bare.htm')})},
    ];
    const failures: string[] = [];
    await compare(alone, pair, token, steps, failures);
    assert.deepEqual(failures, [], failures.join('\n'));
    const after = await observe(pair, token, steps[2]!);
    assert.match(JSON.stringify(after), /\/view\/v2\.f\./, 'file scope after the session opened it');
    const before = JSON.stringify(await observe(pair, token, steps[3]!));
    assert.match(before, /\/view\/v2\.d\./, 'its neighbour keeps the directory scope');
  } finally {
    await mesh?.stop();
    for (const child of [backend, python]) if (child) await stopServer(child);
    for (const h of hosts) h.close();
    removeScratch(alone.scratch);
    removeScratch(pair.scratch);
    fs.rmSync(docs, {recursive: true, force: true});
  }
});
