// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The OCaml /view library (ocaml/view, mesh_view) against view.py, codeview.py and browse.py: the
// same operations on the same throwaway tree, run through both, must give the same answers
// (descriptions and signed URLs, refusals with their status and text, served paths, listings,
// pages byte for byte, the history bridge's offset, the constant tables). The probe is
// ocaml/view/test/view_probe.exe; the Python side calls the module functions the routes call,
// with the clock and the nonce fixed. The Python answers are recorded in tests/fixtures/golden/view-core.json and
// view-core-deny.json (tests/helpers/golden.ts, the scratch directories and the checkout as placeholders): without
// server.py, the probe is checked against them. The MAC of a signed URL covers the absolute path of its scope, which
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

const PYTHON = String.raw`
import asyncio, json, os, re, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
request = json.load(sys.stdin)
import secrets
secrets.token_urlsafe = lambda n=None: "NONCE"
from aiohttp import web
import view, codeview, browse
view.configure(request["token"], request["conf"])
view._now = lambda: request["now"]

def error(e):
    text = e.text
    return {"error": e.status, "text": None if text == f"{e.status}: {e.reason}" else text}

class Req:
    def __init__(self, op):
        self.query = {k: "1" for k in ("static", "source", "raw") if op.get(k)}
        self.headers = {}
        if op.get("dest") is not None:
            self.headers["Sec-Fetch-Dest"] = op["dest"]
        if op.get("range"):
            self.headers["Range"] = "bytes=0-1"
        self.method = "GET"

async def framed(request, handle, headers, content_type):
    handle.close()
    return {"kind": "framed", "type": content_type, "csp": view.active_csp()}
view._history_html_response = framed

def plan(op):
    folder = Path(request["scratch"]) / "plan"
    folder.mkdir(exist_ok=True)
    path = folder / op["name"]
    path.write_bytes(bytes.fromhex(op["content"]))
    handle = open(path, "rb")
    try:
        resp = asyncio.run(view._respond(Req(op), path, handle))
    except web.HTTPException as e:
        handle.close()
        return error(e)
    if isinstance(resp, dict):
        return resp
    if isinstance(resp, view._DescriptorResponse):
        handle.close()
        return {"kind": "stream", "type": resp.headers["Content-Type"],
                "csp": resp.headers.get("Content-Security-Policy")}
    handle.close()
    return {"kind": "page", "csp": resp.headers["Content-Security-Policy"], "text": resp.text}

def run(op):
    kind = op["op"]
    if kind == "api_view":
        body = op["body"]
        if not isinstance(body, dict):
            raise web.HTTPBadRequest(text="JSON object expected")
        return view.describe_target(body.get("target"), body.get("base"), body.get("bases") or [])
    if kind == "api_ls":
        body = op["body"]
        if not isinstance(body, dict) or view._clean_path_arg(body.get("path")) is None:
            raise web.HTTPBadRequest(text="Path expected")
        return browse.listing(body["path"], view.clean_bases(body.get("base"), body.get("bases")))
    if kind == "stat":
        return view.stat_target(op["target"])
    if kind == "clean_bases":
        return view.clean_bases(op.get("base"), op.get("bases"))
    if kind == "resolve_relative":
        return str(view.resolve_relative(op["target"], op["bases"]))
    if kind == "denied":
        return view._denied(Path(op["path"]).resolve())
    if kind == "file_scope_only":
        return view.file_scope_only(Path(op["path"]).resolve())
    if kind == "deny_account_files":
        return view.deny_account_files(op["folders"])
    if kind == "view":
        cap, _, rest = op["tail"].partition("/")
        mode, exp, mac = view._parse_capability(cap)
        if "\0" in rest:
            raise web.HTTPForbidden()
        lexical = Path(os.path.normpath("/" + rest))
        if view._lexically_denied(lexical) or not view._mac_ok(lexical, mode, exp, mac):
            raise web.HTTPForbidden()
        try:
            path = view.resolve_doc(str(lexical))
        except web.HTTPException:
            raise web.HTTPNotFound()
        protected = view._authorize(path, mode, exp, mac)
        view._open_checked(path, protected).close()
        return {"served": str(path)}
    if kind == "plan":
        return plan(op)
    if kind == "bridge":
        return view._history_bridge_offset(bytes.fromhex(op["bytes"]))
    if kind == "names":
        out = []
        for n in op["names"]:
            served = view.content_type(n)
            out.append([Path(n).suffix, Path(n).suffix.lower(), served, view.is_inert(served),
                        view.frame_sandbox(served), codeview.language_for(Path(n))])
        return out
    if kind == "paths":
        return [[str(Path(p)), os.path.normpath(p), os.path.expanduser(p)] for p in op["paths"]]
    if kind == "monaco_file":
        try:
            path = (codeview.MONACO / op["tail"]).resolve()
            if codeview.MONACO not in path.parents or not path.is_file():
                return None
        except (ValueError, OSError):
            return None
        return str(path)
    if kind == "monaco_version":
        # codeview._monaco_version on the text of loader.js
        match = re.search(r"Version: ([0-9][0-9A-Za-z.\-]*)", op["text"][:2000])
        return match[1] if match else "unknown"
    if kind == "viewlib":
        name = op["name"]
        return ["own", name] if name in view.VIEWLIB_OWN else ["vendor", name] if name in view.VIEWLIB else None
    if kind == "constants":
        return {"deny_under_home": list(view.DENY_UNDER_HOME), "deny_not_walked": sorted(view.DENY_NOT_WALKED),
                "account_login_files": list(view.ACCOUNT_LOGIN_FILES), "search_skip": sorted(view.SEARCH_SKIP),
                "code_lang": codeview.CODE_LANG, "code_names": codeview.CODE_NAMES,
                "csp_active": view.CSP_ACTIVE, "csp_static": view.CSP_STATIC,
                "markdown_csp": view.markdown_csp("NONCE"), "code_csp": codeview.code_csp("NONCE", view.SANDBOX_DOC),
                "view_headers": view.VIEW_HEADERS, "deny": [str(p) for p in view.VIEW_DENY]}
    if kind == "file_scope_all_until":
        return view._file_scope_all_until()
    return {"unknown": kind}

results = []
for op in request["ops"]:
    try:
        results.append(run(op))
    except web.HTTPException as e:
        results.append(error(e))
    except (OSError, RuntimeError):
        # what the route lets escape: aiohttp answers 500
        results.append({"error": 500, "text": None})
print(json.dumps(results))
`;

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
    const scratchPython = path.join(root, 'scratch');
    fs.mkdirSync(scratchPython);
    const request = {home, conf, now: NOW, token: TOKEN, static: path.join(REPO, 'static'),
      monaco: path.join(REPO, 'static', 'vendor', 'monaco'), scratch: scratchPython, ops: ops(home, outside, shared)};
    const env = {PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: path.join(home, '.local', 'share'), LANG: 'C.UTF-8'};
    const golden = new Golden('view-core', {'<root>': root, '<shared>': shared, '<repo>': REPO});
    const python = golden.value('every operation', () => masked(JSON.parse(execFileSync(process.env.MESH_PYTHON || 'python3',
      ['-I', '-c', PYTHON, REPO], {cwd: root, env, input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 1 << 28}))));
    // each side starts with no session-opened document: the Python run wrote its table
    fs.rmSync(path.join(conf, 'session-opened-documents.json'), {force: true});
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
      const run = (program: string, args: string[]): any => JSON.parse(execFileSync(program, args,
        {cwd: root, env, input: JSON.stringify(request), encoding: 'utf8'}))[0].deny;
      assert.deepEqual(run(probe, []), golden.value(`variant ${i}`, () => run(process.env.MESH_PYTHON || 'python3',
        ['-I', '-c', PYTHON, REPO])), JSON.stringify(extra));
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
