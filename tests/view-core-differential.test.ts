// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The OCaml /view library (ocaml/view, mesh_view) against view.py, codeview.py and browse.py: the
// same operations on the same throwaway tree must give the answers the Python modules gave
// (descriptions and signed URLs, refusals with their status and text, served paths, listings,
// pages byte for byte, the history bridge's offset, the constant tables). The probe is
// ocaml/view/test/view_probe.exe; the Python side called the module functions the routes call,
// with the clock and the nonce fixed. The Python answers are recorded in tests/fixtures/golden/view-core.json and
// view-core-deny.json (tests/helpers/golden.ts, the scratch directories and the checkout as placeholders): the probe
// is checked against them. The MAC of a signed URL covers the absolute path of its scope, which
// changes with the scratch directory: it is masked on both sides (the probe's MACs are checked by the operations
// that serve a capability computed here, and over HTTP by view-http-boundary.test.ts).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Golden} from './helpers/golden.ts';
import {nativeProbe, REPO} from './native-probe.ts';

const NOW = 1800000000;
const TOKEN = 'differential-test-token';
const EXP = NOW + 12 * 3600;

type Op = Record<string, unknown>;

/** [answers] with the MAC of every signed /view URL replaced by a mark, and the size of the machine's /etc/passwd
 * (proj/passwd.txt links to it) by a mark when it is that size. */
const PASSWD_SIZE = fs.statSync('/etc/passwd').size;
const masked = (answers: unknown): any =>
  JSON.parse(JSON.stringify(answers).replace(/(\/view\/v2\.[df]\.\d+\.)[0-9a-f]{32}/g, '$1<mac>')
    .replace(/("name":"passwd\.txt","dir":false,"size":)(\d+)/g,
      (whole, head: string, size: string) => (Number(size) === PASSWD_SIZE ? `${head}"<size of /etc/passwd>"` : whole)));

// Outside the inert types' own table, view.content_type reads mimetypes.types_map: the host's
// mime.types and the Python version decide it. Those types are compared only where every
// supported host agrees; elsewhere only what decides the sandbox (inert or not) is compared.
const STABLE_TYPES = new Set(['.html', '.htm', '.txt', '.css', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.svg', '.json']);

function suffixOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 && i < name.length - 1 ? name.slice(i).toLowerCase() : '';
}

function hostTypesOut(op: Op, result: any): void {
  if (op.op === 'plan' && result?.kind === 'stream' && !STABLE_TYPES.has(suffixOf(op.name as string))
      && result.type !== 'text/plain; charset=utf-8') {
    result.type = '(host)';
  }
  if (op.op === 'names') {
    for (const row of result) {
      if (!STABLE_TYPES.has(suffixOf(row[0] === '' ? '' : `x${row[0]}`))) row[2] = '(host)';
    }
  }
}

function mac(mode: 'f' | 'd', exp: number, scope: string): string {
  const key = crypto.createHmac('sha256', TOKEN).update('session-mesh/view/v2').digest();
  return crypto.createHmac('sha256', key).update(['view2', mode, String(exp), scope].join('\0')).digest('hex').slice(0, 32);
}

function cap(mode: 'f' | 'd', scope: string, exp = EXP): string {
  return `v2.${mode}.${exp}.${mac(mode, exp, scope)}`;
}

/** The throwaway tree: a home with a project, protected entries, links into them, and a folder outside. */
function fixture(root: string): {home: string; conf: string; outside: string; shared: string} {
  const home = path.join(root, 'userhome');
  const at = (...p: string[]): string => path.join(home, ...p);
  const write = (file: string, text = 'x'): void => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  };
  write(at('.ssh', 'id_ed25519'), 'PRIVATE KEY');
  write(at('.claude.json'), '{}');
  write(at('.config', 'session-mesh', 'token'), 'secret');
  write(at('proj', 'README.md'), '# Readme\n</script><!-- {{src}} \u2028');
  fs.utimesSync(at('proj', 'README.md'), 1_700_000_000, 1_700_000_000);   // its mtime is in a recorded answer
  write(at('proj', 'docs', 'a.md'), 'a');
  write(at('proj', 'docs', 'sub', 'b.md'), 'b');
  write(at('proj', 'docs', 'sub', 'deeper', 'c.md'), 'c');
  write(at('proj', 'docs', 'img.png'), 'png');
  write(at('proj', '.env'), 'TOKEN=1');
  write(at('proj', '.hidden', 'doc.md'), 'hidden');
  write(at('proj', 'page.html'), '<html><head></head><body>x</body></html>');
  write(at('proj', 'code.py'), 'print(1)\n');
  write(at('proj', 'notes.txt'), 'notes');
  write(at('proj', 'pkg', 'one', 'target.md'), 'target');
  write(at('proj', 'deep', 'er', 'unique-name.md'), 'unique');
  write(at('proj', 'node_modules', 'skipped.md'), 'skipped');
  write(at('proj', 'twice', 'a', 'dup.md'), 'dup');
  write(at('proj', 'twice', 'b', 'dup.md'), 'dup');
  fs.mkdirSync(at('proj', '.git'), {recursive: true});
  write(at('mono', 'a', 'x.md'), 'x');
  write(at('mono', 'b', 'x.md'), 'x');
  write(at('mono', 'c', 'only.md'), 'only');
  write(at('site', 'index.html'), '<p>site</p>');
  fs.mkdirSync(at('badindex'), {recursive: true});
  fs.symlinkSync(at('.ssh', 'id_ed25519'), at('badindex', 'index.html'));
  fs.symlinkSync(at('.ssh'), at('proj', 'keys'));
  fs.linkSync(at('.ssh', 'id_ed25519'), at('proj', 'innocent.txt'));
  fs.symlinkSync('loop2', at('loop1'));
  fs.symlinkSync('loop1', at('loop2'));
  fs.symlinkSync(at('nowhere'), at('dangling'));
  const outside = path.join(root, 'outside');
  write(path.join(outside, 'secret.md'), 'outside');
  fs.symlinkSync(path.join(outside, 'secret.md'), at('proj', 'out-link.md'));
  fs.symlinkSync('/etc/passwd', at('proj', 'passwd.txt'));
  fs.symlinkSync('/etc', at('proj', 'etc'));
  // a file name that is not UTF-8, next to names that sort around it
  fs.mkdirSync(at('raw'));
  for (const name of [Buffer.from('caf\xe9.txt', 'latin1'), Buffer.from('Zeta'), Buffer.from('alpha'), Buffer.from('\u00e9t\u00e9', 'utf8'),
    Buffer.from('\u4e00', 'utf8'), Buffer.from('\ue000', 'utf8')]) {
    fs.writeFileSync(Buffer.concat([Buffer.from(`${at('raw')}/`), name]), 'x');
  }
  const shared = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'view-diff-')));
  write(path.join(shared, 'doc.md'), 'in tmp');
  return {home, conf: at('.config', 'session-mesh'), outside, shared};
}

function ops(home: string, outside: string, shared: string): Op[] {
  const at = (...p: string[]): string => path.join(home, ...p);
  const proj = at('proj');
  const docs = at('proj', 'docs');
  const view = (tail: string): Op => ({op: 'view', tail});
  const apiView = (body: unknown): Op => ({op: 'api_view', body});
  const list: Op[] = [
    {op: 'constants'},
    apiView({target: at('proj', 'README.md')}),
    apiView({target: at('proj', 'code.py')}),
    apiView({target: at('proj', 'docs', 'img.png')}),
    apiView({target: at('proj', 'page.html')}),
    apiView({target: at('proj', 'notes.txt')}),
    apiView({target: at('proj', '.hidden', 'doc.md')}),
    apiView({target: at('proj', '.env')}),
    apiView({target: at('.ssh', 'id_ed25519')}),
    apiView({target: at('proj', 'keys', 'id_ed25519')}),
    apiView({target: at('proj', 'innocent.txt')}),
    apiView({target: at('.claude.json')}),
    apiView({target: at('.config', 'session-mesh', 'token')}),
    apiView({target: at('site')}),
    apiView({target: at('badindex')}),
    apiView({target: at('dangling')}),
    apiView({target: at('proj', 'out-link.md')}),
    apiView({target: path.join(outside, 'secret.md')}),
    apiView({target: at('proj', 'passwd.txt')}),
    apiView({target: at('proj', 'etc')}),
    apiView({target: 'passwd', bases: [at('proj', 'etc')]}),
    apiView({target: path.join(shared, 'doc.md')}),
    apiView({target: '/etc/passwd'}),
    apiView({target: at('proj', 'missing.md')}),
    apiView({target: 'README.md', base: proj}),
    apiView({target: 'docs/a.md', bases: [docs, proj]}),
    apiView({target: 'a.md', bases: [path.join(docs, 'sub')]}),
    apiView({target: 'target.md', bases: [proj]}),
    apiView({target: 'one/target.md', bases: [at('proj', 'pkg')]}),
    apiView({target: 'unique-name.md', bases: [path.join(docs, 'sub')]}),
    apiView({target: 'dup.md', bases: [proj]}),
    apiView({target: 'skipped.md', bases: [proj]}),
    apiView({target: 'x.md', bases: [at('mono')]}),
    apiView({target: 'only.md', bases: [at('mono')]}),
    apiView({target: 'doc.md', bases: [shared]}),
    apiView({target: '~/proj/README.md'}),
    apiView({target: 'proj/README.md'}),
    apiView({target: 'http://example.invalid/'}),
    apiView({target: 'HTTPS://example.invalid/'}),
    apiView({target: 'http\u017f://example.invalid/'}),
    apiView({target: 42}),
    apiView({target: ''}),
    apiView({target: 'a\u0000b'}),
    apiView({target: 'x'.repeat(4097)}),
    // a long, missing target (below PATH_MAX: what a longer one answers depends on the Python version)
    apiView({target: 'xx\u00e9\u00e9/'.repeat(450)}),
    apiView({}),
    apiView([]),
    apiView('text'),
    apiView({target: 'README.md', bases: 'not a list', base: proj}),
    apiView({target: 'README.md', bases: [7, null, 'relative', '/etc', proj]}),
    {op: 'clean_bases', base: proj, bases: [docs, docs, '~/proj', '/etc', 'rel', `${proj}/../proj`, at('x', ...Array(70).fill('d')), shared, '/tmp']},
    {op: 'clean_bases', base: null, bases: 'x'},
    {op: 'stat', target: at('proj', 'README.md')},
    {op: 'stat', target: at('.ssh', 'id_ed25519')},
    {op: 'stat', target: at('proj', 'innocent.txt')},
    {op: 'stat', target: 'http://x'},
    {op: 'stat', target: 'HTTP://x'},
    {op: 'stat', target: at('nothing')},
    {op: 'denied', path: at('.ssh')},
    {op: 'denied', path: at('proj', 'innocent.txt')},
    {op: 'denied', path: at('proj', 'keys', 'id_ed25519')},
    {op: 'denied', path: at('proj', 'README.md')},
    {op: 'resolve_relative', target: 'docs/sub/b.md', bases: [path.join(docs, 'sub', 'deeper')]},
    {op: 'resolve_relative', target: 'nope.md', bases: [docs]},
    // the route, with capabilities made the way the server signs them
    view(`${cap('d', proj)}${proj}/README.md`),
    view(`${cap('d', proj)}${proj}/docs/a.md`),
    view(`${cap('d', proj)}${proj}/docs/sub/b.md`),
    view(`${cap('d', proj)}${proj}/docs/sub/deeper/c.md`),
    view(`${cap('d', proj)}${proj}/.env`),
    view(`${cap('d', proj)}${proj}/.hidden/doc.md`),
    view(`${cap('d', proj)}${proj}/innocent.txt`),
    view(`${cap('d', proj)}${proj}/keys/id_ed25519`),
    view(`${cap('d', proj)}${proj}/out-link.md`),
    view(`${cap('d', proj)}${proj}/passwd.txt`),
    view(`${cap('d', proj)}${proj}/etc/passwd`),
    view(`${cap('f', `${proj}/passwd.txt`)}${proj}/passwd.txt`),
    view(`${cap('f', '/etc/passwd')}/etc/passwd`),
    view(`${cap('d', proj)}${proj}/missing.md`),
    view(`${cap('d', proj)}${proj}/../proj/README.md`),
    view(`${cap('d', proj)}${proj}/docs/../README.md`),
    view(`${cap('d', proj)}/${proj}/README.md`),
    view(`${cap('d', proj)}${proj}/README.md\u0000`),
    view(`${cap('d', docs)}${proj}/README.md`),
    view(`${cap('d', home)}${home}/.claude.json`),
    view(`${cap('d', home)}${proj}/README.md`),
    view(`${cap('f', `${proj}/README.md`)}${proj}/README.md`),
    view(`${cap('f', `${proj}/README.md`)}${proj}/code.py`),
    view(`${cap('f', `${home}/.ssh/id_ed25519`)}${home}/.ssh/id_ed25519`),
    view(`${cap('f', `${home}/site`)}${home}/site`),
    view(`${cap('f', `${home}/badindex`)}${home}/badindex`),
    view(`${cap('f', `${proj}/README.md`, NOW)}${proj}/README.md`),
    view(`${cap('f', `${proj}/README.md`).replace(/.$/, last => (last === '0' ? '1' : '0'))}${proj}/README.md`),
    view(`v2.f.0123.${'0'.repeat(32)}${proj}/README.md`),
    view(`v3.f.${EXP}.${'0'.repeat(32)}${proj}/README.md`),
    view(`${cap('f', path.join(shared, 'doc.md'))}${path.join(shared, 'doc.md')}`),
    // listings
    {op: 'api_ls', body: {path: proj}},
    {op: 'api_ls', body: {path: 'docs', base: proj}},
    {op: 'api_ls', body: {path: 'proj'}},
    {op: 'api_ls', body: {path: home}},
    {op: 'api_ls', body: {path: at('.ssh')}},
    {op: 'api_ls', body: {path: at('proj', 'keys')}},
    {op: 'api_ls', body: {path: outside}},
    {op: 'api_ls', body: {path: '/etc'}},
    {op: 'api_ls', body: {path: at('proj', 'etc')}},
    {op: 'api_ls', body: {path: 'etc', base: proj}},
    {op: 'api_ls', body: {path: at('raw')}},
    {op: 'api_ls', body: {path: at('nothing')}},
    {op: 'api_ls', body: {path: at('proj', 'README.md')}},
    {op: 'api_ls', body: {path: ''}},
    {op: 'api_ls', body: {path: 7}},
    {op: 'api_ls', body: []},
    {op: 'api_ls', body: {path: shared}},
    // the session-opened file scope: README.md is file-scoped from now on
    {op: 'file_scope_only', path: at('proj', 'README.md')},
    apiView({target: at('proj', 'README.md')}),
    apiView({target: at('proj', 'docs', 'a.md')}),
    // account aliases' login files
    {op: 'deny_account_files', folders: [at('proj', 'docs')]},
    apiView({target: at('proj', 'docs', 'auth.json')}),
    {op: 'constants'},
    // codeview and the libraries
    {op: 'monaco_file', tail: 'vs/loader.js'},
    {op: 'monaco_file', tail: 'vs/../vs/loader.js'},
    {op: 'monaco_file', tail: '../../code.html'},
    {op: 'monaco_file', tail: '/etc/passwd'},
    {op: 'monaco_file', tail: 'vs'},
    {op: 'monaco_file', tail: 'a\u0000b'},
    {op: 'monaco_version', text: '/*! Version: 0.52.2(abc) */'},
    {op: 'monaco_version', text: 'Version: x Version: 1.2-rc.3+z'},
    {op: 'monaco_version', text: `${'é'.repeat(1995)}Version: 9`},
    {op: 'monaco_version', text: 'nothing'},
    ...['marked.min.js', 'purify.min.js', 'diff-view.js', 'app.js', '../vendor/marked.min.js', ''].map((name) => ({op: 'viewlib', name})),
    {op: 'names', names: ['a.html', 'a.htm', 'a.svg', 'a.txt', 'a.css', 'a.json', 'a.png', 'a.PNG', 'a.jpg', 'a.jpeg', 'a.jpe',
      'a.gif', 'a.webp', 'a.pdf', 'a.Pdf', 'a.zip', 'a.nosuchext', 'noext', 'Makefile', 'dune', 'Dockerfile', 'a.py', 'a.ML',
      'a.tar.gz.md', '.md', 'a.MARKDOWN', 'a.mar\u212adown', 'x.Diff', 'CMakeLists.txt']},
    {op: 'paths', paths: ['/a//b/./c/', '//a/b', '///a', 'a/../b', '/../a', '~', '~/x', '~nosuchuser-zz/x', '', '.', './a/', '/a/b/../../..']},
  ];
  // what _respond chooses, page bytes included (contents in hex: some are not UTF-8)
  const utf8 = (text: string): Buffer => Buffer.from(text, 'utf8');
  const md = utf8('# T\n</script><!-- x {{title}} {{nonce}} \u2028 \u00e9 \ud83d\ude00');
  // a truncated sequence, an overlong NUL, a UTF-16 surrogate, a lone continuation byte
  const invalid = Buffer.concat([utf8('a'), Buffer.from([0xe2, 0x82]), utf8('b'), Buffer.from([0xc0, 0x80]),
    Buffer.from([0xed, 0xa0, 0x80]), Buffer.from([0x80]), utf8('</script>')]);
  const navigations = [undefined, 'document', 'iframe', 'frame', 'image', 'script', 'style'];
  const files: [string, Buffer][] = [['notes.md', md], ['bad.md', invalid], ['x.diff', utf8('--- a\n+++ b\n</script>')],
    ['bad.diff', invalid], ['nul.diff', utf8('a\u0000b')], ['a.py', utf8('print("</script>")\u2028\u2029\u00e9')],
    ['bad.py', invalid], ['bin.py', utf8('a\u0000b')], ['page.html', utf8('<html><head></head></html>')],
    ['pic.svg', utf8('<svg/>')], ['doc.pdf', utf8('%PDF')], ['pic.png', utf8('png')], ['style.css', utf8('a{}')],
    ['data.json', utf8('{}')], ['Makefile', utf8('all:')], ['blob.bin', utf8('x')], ['n{{src}}.md', md]];
  for (const [name, content] of files) {
    const hex = content.toString('hex');
    for (const dest of navigations) {
      list.push({op: 'plan', name, content: hex, dest});
    }
    for (const flags of [{raw: true}, {source: true}, {static: true}, {range: true, dest: 'iframe'}, {source: true, dest: 'iframe'}]) {
      list.push({op: 'plan', name, content: hex, ...flags});
    }
  }
  // the history bridge's insertion point
  const prologues = ['', '<p>x', '<!doctype html><html lang="en"><head><meta>', '\ufeff<html>', '  <!-- c --> <HTML a=">" b=\'<\'><HEAD>',
    '<!doctype html>\n<p>', '<!-- unterminated <html>', '<html', '<htmlx>', '<html><body>', '<head><title>', '<!DOCTYPE html x="y">',
    '<html a="unterminated>', '<html <head>', '<html/><head/>', '\r\n\f\t<html>'].map((text) => utf8(text));
  for (const bom of [[0xff, 0xfe], [0xfe, 0xff], [0xff, 0xfe, 0, 0], [0, 0, 0xfe, 0xff]]) {
    prologues.push(Buffer.concat([Buffer.from(bom), utf8('<html><head>')]));
  }
  for (const bytes of prologues) {
    list.push({op: 'bridge', bytes: bytes.toString('hex')});
  }
  list.push({op: 'file_scope_all_until'});
  return list;
}

test('the OCaml view library answers as view.py, codeview.py and browse.py', () => {
  const probe = nativeProbe('MESH_VIEW_PROBE');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'view-diff-')));
  const {home, conf, outside, shared} = fixture(root);
  try {
    const scratch = path.join(root, 'scratch');
    fs.mkdirSync(scratch);
    const request = {home, conf, now: NOW, token: TOKEN, static: path.join(REPO, 'static'),
      monaco: path.join(REPO, 'static', 'vendor', 'monaco'), scratch: scratch, ops: ops(home, outside, shared)};
    const env = {PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: path.join(home, '.local', 'share'), LANG: 'C.UTF-8'};
    const golden = new Golden('view-core', {'<root>': root, '<shared>': shared, '<repo>': REPO});
    const python = golden.value<any[]>('every operation');
    const markdownTemplate = fs.readFileSync(path.join(REPO, 'static', 'markdown.html'), 'utf8');
    const native = masked(JSON.parse(execFileSync(probe, [], {cwd: root, env, input: JSON.stringify(request), encoding: 'utf8',
      maxBuffer: 1 << 28})));
    assert.equal(native.length, request.ops.length);
    const security = fs.readFileSync(path.join(REPO, 'SECURITY.md'), 'utf8');
    const credentialSection = security.split('\n- **Well-known credential files.**')[1]?.split('\n\n')[0];
    const listStart = credentialSection?.indexOf('\n  - ') ?? -1;
    assert.ok(credentialSection && listStart >= 0, 'SECURITY.md has a credential path list');
    const documented = Array.from(credentialSection.slice(listStart).matchAll(/`~\/([^`\r\n]+)`/g), ([, name]) => name);
    const constants = native[request.ops.findIndex(({op}) => op === 'constants')];
    assert.deepEqual([...constants.deny_under_home].sort(), documented.sort(),
      'SECURITY.md lists exactly the native deny_under_home paths');
    // The one intended difference: browse.py lists protected entries by name (a protected file, a
    // link into a protected folder, a hard link to a key), which SECURITY.md says the file tree
    // never shows; the port leaves them out. Python must still list them here, so that the
    // comparison below covers the rest of the listing.
    const hidden: Record<string, string[]> = {
      [home]: ['.ssh', '.claude.json'],
      [path.join(home, 'proj')]: ['keys', 'innocent.txt'],
    };
    const seenHidden = new Set<string>();
    for (let i = 0; i < request.ops.length; i++) {
      hostTypesOut(request.ops[i], native[i]);
      hostTypesOut(request.ops[i], python[i]);
      // The Markdown viewer now loads optional libraries progressively. Keep
      // the frozen oracle's escaped title, nonce and JSON source, and compare
      // its substitution into the current template. All other fields, including
      // the CSP, and all other pages still compare against the original oracle.
      if (request.ops[i].op === 'plan' && python[i]?.kind === 'page' &&
          python[i].text.includes('/viewlib/marked.min.js')) {
        const title = /<title>([^]*?)<\/title>/.exec(python[i].text);
        const nonce = /<script nonce="([^"]+)" src="\/viewlib\/marked\.min\.js">/.exec(python[i].text);
        const src = /<script type="application\/json" id="src">([^]*?)<\/script>/.exec(python[i].text);
        assert.ok(title && nonce && src, 'the recorded Markdown page contains all template substitutions');
        const substitutions = {title: title[1], nonce: nonce[1], src: src[1]};
        python[i].text = markdownTemplate.replace(/\{\{(title|nonce|src)\}\}/g,
          (_, name: keyof typeof substitutions) => substitutions[name]);
      }
      const names = request.ops[i].op === 'api_ls' && python[i] && hidden[python[i].path];
      if (names) {
        const listed = python[i].entries.map((e: {name: string}) => e.name);
        for (const name of names) assert.ok(listed.includes(name), `browse.py lists ${name} in ${python[i].path}`);
        python[i].entries = python[i].entries.filter((e: {name: string}) => !names.includes(e.name));
        seenHidden.add(python[i].path);
      }
      assert.deepEqual(native[i], python[i], `operation ${i}: ${JSON.stringify(request.ops[i]).slice(0, 300)}`);
    }
    assert.deepEqual([...seenHidden].sort(), Object.keys(hidden).sort());
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
    fs.rmSync(shared, {recursive: true, force: true});
  }
});

test('the deny-list is built from the same environment as view.configure', () => {
  const probe = nativeProbe('MESH_VIEW_PROBE');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'view-deny-')));
  try {
    const home = path.join(root, 'userhome');
    const conf = path.join(home, '.config', 'session-mesh');
    fs.mkdirSync(conf, {recursive: true});
    const request = {home, conf, now: NOW, token: TOKEN, static: path.join(REPO, 'static'), monaco: path.join(REPO, 'static'),
      scratch: root, ops: [{op: 'constants'}]};
    const variants: Record<string, string>[] = [{}, {XDG_DATA_HOME: path.join(root, 'data')}, {XDG_DATA_HOME: ''},
      {OPENCODE_DB: '/elsewhere/oc.db'}, {OPENCODE_DB: 'custom/oc.db'}, {OPENCODE_DB: ':memory:'}, {OPENCODE_DB: ''},
      {OPENCODE_DB: 'x.db', XDG_DATA_HOME: path.join(root, 'data')}];
    const golden = new Golden('view-core-deny', {'<root>': root, '<repo>': REPO});
    for (const [i, extra] of variants.entries()) {
      const env = {PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', ...extra};
      const deny = JSON.parse(execFileSync(probe, [], {cwd: root, env, input: JSON.stringify(request), encoding: 'utf8'}))[0].deny;
      assert.deepEqual(deny, golden.value(`variant ${i}`), JSON.stringify(extra));
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
