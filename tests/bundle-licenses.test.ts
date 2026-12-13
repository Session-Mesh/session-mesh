// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// scripts/bundle-licenses.mjs: the third-party notices of a bundle. Every component the build lists
// must name a licence text that is a file of the bundle, or the build stops. The OCaml packages come
// from dune's link rules and opam (stand-ins here). The bundle holds no Python runtime.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, test} from 'node:test';
import {createHash} from 'node:crypto';
import {GMP_TEXTS, NATIVE_TARGETS, VENDORED, gmpComponent, indexProblems, ocamlComponents, otherComponents, sqliteComponent, renderIndex, sourceStatement,
  writeNotices} from '../scripts/bundle-licenses.mjs';
import {applyLicencePolicy, BUNDLE_LICENCES, labelProblems, REVIEWED_EXCEPTIONS} from '../scripts/bundle/licence-policy.mjs';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, {recursive: true, force: true}); });
function scratch(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-licences-'));
  roots.push(root);
  return root;
}
const write = (file: string, text: string, mode = 0o644) => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text, {mode}); };

describe('the index of third-party components', () => {
  test('every component names a non-empty file of the bundle, or the notices are refused', () => {
    const bundle = scratch();
    write(path.join(bundle, 'licenses/a/LICENSE'), 'text');
    write(path.join(bundle, 'licenses/empty'), '');
    const records = [
      {component: 'a', version: '1', licence: 'MIT', files: ['licenses/a/LICENSE']},
      {component: 'b', version: '2', licence: 'ISC', files: []},
      {component: 'c', version: '3', licence: 'ISC', files: ['licenses/missing']},
      {component: 'd', version: '4', licence: 'ISC', files: ['licenses/empty']},
      {component: 'e', version: '5', licence: 'ISC', files: ['../outside']},
      {component: 'f', version: '6', licence: 'MIT', files: ['licenses/sbom.cdx']},
    ];
    write(path.join(bundle, 'licenses/sbom.cdx'), '{"bomFormat": "CycloneDX", "components": []}');
    assert.deepEqual(indexProblems(bundle, records), ['b: no licence file', 'c: licenses/missing is not a non-empty file of the bundle',
      'd: licenses/empty is not a non-empty file of the bundle', 'e: ../outside is not a non-empty file of the bundle',
      'f: licenses/sbom.cdx is a JSON document, not a licence text']);
    assert.throws(() => writeNotices(bundle, records, {sourceUrl: 'https://example.invalid/x', revision: 'abc'}), /incomplete or refused third-party notices/);
    assert.ok(!fs.existsSync(path.join(bundle, 'licenses/THIRD-PARTY.md')));
    writeNotices(bundle, records.slice(0, 1), {sourceUrl: 'https://example.invalid/x', revision: 'abc'});
    assert.match(fs.readFileSync(path.join(bundle, 'licenses/THIRD-PARTY.md'), 'utf8'), /\| a \| 1 \| MIT \| `licenses\/a\/LICENSE` \|/);
  });

  test('the source statement names the repository, the revision and the native programs\' source', () => {
    const text = sourceStatement({sourceUrl: 'https://example.invalid/session-mesh', revision: 'f00d', dirty: true});
    assert.match(text, /https:\/\/example\.invalid\/session-mesh\n {2}revision f00d/);
    assert.match(text, /built from ocaml\/ at that revision/);
    assert.match(text, /bin\/mesh-runner and bin\/mesh-client/);
    assert.match(text, /local changes that are not part of that revision/);
    assert.doesNotMatch(text, /runtime\/python|CPython/);
    assert.match(renderIndex([{component: 'x|y', version: '1', licence: 'MIT', files: ['f']}]), /\| x\\\|y \|/);
  });
});

// Stand-ins: dune names one archive of each package per program; opam answers var, list and source.
function opamFixture(packages: Record<string, {doc?: Record<string, string>; source?: Record<string, string>}>) {
  const root = scratch();
  const [fakes, lib, doc, sources] = ['fakes', 'lib', 'doc', 'sources'].map((name) => path.join(root, name));
  for (const [name, spec] of Object.entries(packages)) {
    for (const [file, text] of Object.entries(spec.doc ?? {})) write(path.join(doc, name, file), text);
    for (const [file, text] of Object.entries(spec.source ?? {})) write(path.join(sources, name, file), text);
  }
  const archives = Object.keys(packages).map((name) => `${lib}/${name}/${name}.cmxa`).join(' ');
  const rows = Object.keys(packages).map((name) => `${name} 1.0 "ISC"`).join('\\n');
  write(path.join(fakes, 'opam'), `#!/bin/bash
args=("$@"); [[ $2 == --switch ]] && args=("$1" "\${@:4}")
case \${args[0]} in
  var) [[ \${args[1]} == lib ]] && echo '${lib}' || echo '${doc}' ;;
  list) printf '${rows}\\n' ;;
  source) name=\${args[1]%%.*}; dir=\${args[2]#--dir=}; [[ -d '${sources}'/$name ]] || exit 5; cp -R '${sources}'/$name "$dir" ;;
  exec) echo "(rule (deps ${archives}))" ;;
  *) exit 97 ;;
esac`, 0o755);
  return {fakes, options: {ocamlRoot: root, opamSwitch: 'sw'}};
}

describe('the OCaml packages of the native programs', () => {
  test('the profile helper is included in native dependency and licence discovery', () => {
    assert.equal(NATIVE_TARGETS['runner/bin/mesh_runner_main.exe'], 'mesh-runner');
    assert.equal(NATIVE_TARGETS['client/bin/mesh_client_main.exe'], 'mesh-client');
    assert.equal(Object.keys(NATIVE_TARGETS).length, 2);
  });
  const withPath = <T>(fakes: string, body: () => T): T => {
    const saved = process.env.PATH;
    process.env.PATH = `${fakes}:${saved}`;
    try { return body(); } finally { process.env.PATH = saved; }
  };

  test('each linked package ships its licence: from opam\'s doc, else its source, and the vendored liburing\'s', () => {
    const {fakes, options} = opamFixture({ocaml: {doc: {LICENSE: 'LGPL'}}, plain: {source: {'COPYING.txt': 'LGPL'}},
      uring: {doc: {'LICENSE.md': 'ISC'}, source: {'vendor/liburing/LICENSE': 'MIT', 'vendor/liburing/COPYING': 'LGPL', 'vendor/liburing/COPYING.GPL': 'GPL'}}});
    const bundle = scratch();
    const records = withPath(fakes, () => ocamlComponents(bundle, options));
    const files = Object.fromEntries(records.map((r: {component: string; files: string[]}) => [r.component, r.files]));
    assert.deepEqual(files, {
      'OCaml package ocaml': ['licenses/ocaml/ocaml/LICENSE'],
      'OCaml package plain': ['licenses/ocaml/plain/COPYING.txt'],
      'OCaml package uring': ['licenses/ocaml/uring/LICENSE.md', 'licenses/ocaml/uring/vendor/liburing/LICENSE',
        'licenses/ocaml/uring/vendor/liburing/COPYING', 'licenses/ocaml/uring/vendor/liburing/COPYING.GPL'],
    });
    assert.deepEqual(indexProblems(bundle, records), []);
  });

  test('a linked package without any licence text stops the build', () => {
    const {fakes, options} = opamFixture({ocaml: {doc: {LICENSE: 'LGPL'}}, bare: {source: {'README.md': 'no licence'}}});
    assert.throws(() => withPath(fakes, () => ocamlComponents(scratch(), options)), /no licence text for the OCaml package bare 1\.0/);
  });

  test('the canonical pair covers all native bundle paths for dependency and licence discovery', () => {
    assert.equal(NATIVE_TARGETS['runner/bin/mesh_runner_main.exe'], 'mesh-runner');
    assert.equal(NATIVE_TARGETS['client/bin/mesh_client_main.exe'], 'mesh-client');
    assert.equal(Object.keys(NATIVE_TARGETS).length, 2);
    assert.equal(Object.keys(NATIVE_TARGETS).map(key => NATIVE_TARGETS[key as keyof typeof NATIVE_TARGETS]).join(','),
      'mesh-runner,mesh-client');
  });

  test('mirage-crypto ships the C files that hold the only copy of their notice, and stops the build without them', () => {
    assert.deepEqual(VENDORED['mirage-crypto'], ['src/native/bitfn.h', 'src/native/ghash_ctmul.c']);
    const notices = {'src/native/bitfn.h': 'Copyright (C) 2006-2009 Vincent Hanquez', 'src/native/ghash_ctmul.c': 'Copyright (c) 2016 Thomas Pornin'};
    const {fakes, options} = opamFixture({ocaml: {doc: {LICENSE: 'LGPL'}}, 'mirage-crypto': {doc: {'LICENSE.md': 'ISC'}, source: notices}});
    const bundle = scratch();
    const records = withPath(fakes, () => ocamlComponents(bundle, options));
    const record = records.find((r: {component: string}) => r.component === 'OCaml package mirage-crypto');
    assert.deepEqual(record.files, ['licenses/ocaml/mirage-crypto/LICENSE.md', 'licenses/ocaml/mirage-crypto/src/native/bitfn.h',
      'licenses/ocaml/mirage-crypto/src/native/ghash_ctmul.c']);
    assert.deepEqual(indexProblems(bundle, records), []);
    const without = opamFixture({ocaml: {doc: {LICENSE: 'LGPL'}}, 'mirage-crypto': {doc: {'LICENSE.md': 'ISC'}, source: {'src/native/bitfn.h': 'x'}}});
    assert.throws(() => withPath(without.fakes, () => ocamlComponents(scratch(), without.options)), /mirage-crypto 1\.0 has no src\/native\/ghash_ctmul\.c/);
  });
});

describe('the SQLite in the shared Runner image', () => {
  test('is a public-domain component in the Runner image, with its pinned version and text', () => {
    const bundle = scratch();
    const record = sqliteComponent(bundle, path.resolve(import.meta.dirname, '..'));
    assert.deepEqual([record.component, record.version, record.licence], ['SQLite (in mesh-history and mesh-web)', '3.54.1', 'public domain']);
    assert.deepEqual(record.files, ['licenses/sqlite/LICENSE']);
    assert.deepEqual(indexProblems(bundle, [record]), []);
    const read = (file: string) => fs.readFileSync(path.join(bundle, file));
    assert.deepEqual(applyLicencePolicy([record], read).problems, []);
  });
});

describe('the GMP in the shared Runner image', () => {
  const REPO_ROOT = path.resolve(import.meta.dirname, '..');
  const read = (bundle: string) => (file: string) => fs.readFileSync(path.join(bundle, file));

  test('is the pinned release with its four texts copied unmodified into the bundle, and the reviewed exception satisfied', () => {
    const bundle = scratch();
    const record = gmpComponent(bundle, REPO_ROOT);
    assert.deepEqual([record.component, record.version, record.licence], ['GMP (in mesh-web)', '6.3.0', 'LGPL-3.0-or-later OR GPL-2.0-or-later']);
    assert.deepEqual(record.files, GMP_TEXTS.map((name: string) => `licenses/gmp/${name}`));
    for (const name of GMP_TEXTS) {
      assert.deepEqual(fs.readFileSync(path.join(bundle, 'licenses/gmp', name)), fs.readFileSync(path.join(REPO_ROOT, 'scripts/bundle/notices/gmp', name)));
    }
    assert.match(fs.readFileSync(path.join(bundle, 'licenses/gmp/README'), 'utf8'), /GNU Lesser General Public License[\s\S]*either version 3[\s\S]*GNU General Public License[\s\S]*either version 2/);
    assert.deepEqual(indexProblems(bundle, [record]), []);
    const policy = applyLicencePolicy([record], read(bundle));
    assert.deepEqual(policy.problems, []);
    assert.match(policy.records[0].note, /licence reviewed: GMP 6\.3\.0/);
  });

  test('refuses another version, a changed text and another label', () => {
    const bundle = scratch();
    const record = gmpComponent(bundle, REPO_ROOT);
    assert.match(applyLicencePolicy([{...record, version: '6.3.1'}], read(bundle)).problems.join('\n'), /version 6\.3\.1 is not the reviewed one/);
    assert.match(applyLicencePolicy([{...record, licence: 'LGPL-3.0-or-later'}], read(bundle)).problems.join('\n'), /is not the reviewed/);
    fs.appendFileSync(path.join(bundle, 'licenses/gmp/COPYINGv2'), 'changed');
    assert.match(applyLicencePolicy([record], read(bundle)).problems.join('\n'), /licence text is not the reviewed one/);
  });

  test('takes its version from the pin, and refuses a pin that names no GMP release', () => {
    const root = scratch();
    write(path.join(root, 'scripts/bundle/gmp.sha256'), `${'a'.repeat(64)}  https://example.invalid/other-1.0.tar.xz\n`);
    for (const name of GMP_TEXTS) write(path.join(root, 'scripts/bundle/notices/gmp', name), name);
    assert.throws(() => gmpComponent(scratch(), root), /names no GMP release/);
    write(path.join(root, 'scripts/bundle/gmp.sha256'), `${'a'.repeat(64)}  https://example.invalid/gmp-7.0.1.tar.xz\n`);
    assert.equal(gmpComponent(scratch(), root).version, '7.0.1');
  });

  test('the source statement names both canonical images, SQLite and the GMP pin', () => {
    const text = sourceStatement({sourceUrl: 'https://example.invalid/session-mesh', revision: 'f00d'});
    assert.match(text, /bin\/mesh-runner and bin\/mesh-client are built from ocaml\//);
    assert.match(text, /scripts\/bundle\/gmp\.sha256/);
    assert.match(text, /Runner image contains the SQLite amalgamation/);
  });
});

describe('the licence allow-list of a bundle', () => {
  for (const label of ['Python-2.0, CNRI-Python', 'BSD-3-clause', 'Apache 2.0', 'Apache License 2.0', 'ISC, MIT', 'MIT-0', 'PSF-2.0',
    '(MIT OR Apache-2.0) AND Unicode-3.0', 'Apache-2.0 OR GPL-2.0-only', 'LGPL-2.1-or-later WITH OCaml-LGPL-linking-exception', 'LGPL-3.0-or-later WITH LGPL-3.0-linking-exception',
    'LGPL-2.0-only WITH OCaml-LGPL-linking-exception',
    'Sleepycat', 'MIT, TCL, X11', 'bzip2-1.0.6', 'Zlib', 'BSD-2-Clause', 'AGPL-3.0-or-later',
    '(MIT OR (ISC AND Zlib)), BSD-2-Clause', '((MIT)), ((ISC OR Zlib))', 'Apache-2.0 OR MPL-2.0',
    'MIT OR Apache-2.0, Unicode-3.0', 'ISC, MIT OR Apache-2.0', 'Apache 2.0, BSD-3-Clause OR GPL-2.0-only', 'GPL-2.0-only OR MIT, ISC']) {
    test(`allows ${label}`, () => assert.deepEqual(labelProblems(label), []));
  }
  for (const label of ['see the text', 'not stated', 'OpenSSL', 'Apache-2.0, OpenSSL', 'GPL-3.0-only', 'EPL-2.0', 'LGPL-2.1-or-later', 'LGPL-3.0-or-later',
    // GMP's own label is allowed only through its reviewed exception, never as a list entry.
    'LGPL-3.0-or-later OR GPL-2.0-or-later', 'LGPL-2.0-only', 'GPL-2.0-or-later',
    'Apache-2.0 WITH LLVM-exception', 'GPL-2.0-only OR EPL-2.0', 'public domain',
    // A comma joins whole parts: AND must not bind the first part to the first alternative of the next.
    'GPL-2.0-only, MIT OR Apache-2.0', 'SSPL-1.0, MIT OR Apache-2.0', 'AGPL-1.0-only, ISC OR MIT', 'MIT OR Apache-2.0, GPL-3.0-only',
    // A parenthesis cannot span two comma parts: each part is parsed on its own.
    'GPL-2.0-only, MIT) OR (Apache-2.0', 'GPL-3.0-only) OR (MIT', 'MIT, (GPL-3.0-only', 'GPL-3.0-only), MIT',
    // MPL-2.0 is alternative-only, never on its own: only the reviewed recipe exception may carry it.
    'MPL-2.0', 'MIT, MPL-2.0', 'MPL-2.0 OR GPL-3.0-only']) {
    test(`refuses ${label}`, () => assert.notDeepEqual(labelProblems(label), []));
  }
  test('every allowed licence and every reviewed exception gives its reason', () => {
    for (const [id, reason] of Object.entries(BUNDLE_LICENCES)) assert.ok(reason.length > 10, id);
    for (const [component, exception] of Object.entries(REVIEWED_EXCEPTIONS)) {
      assert.ok(exception.reason.length > 20, component);
      if ('licence' in exception) assert.deepEqual(labelProblems(exception.licence as string), [], component);
    }
  });

  test('every reviewed exception pins its label and its texts (by SHA-256, by content for the GCC libraries, or by a check)', () => {
    for (const [component, exception] of Object.entries(REVIEWED_EXCEPTIONS) as Array<[string, {label?: string; sha256?: string[]; text?: RegExp[]; checked?: string}]>) {
      assert.equal(typeof exception.label, 'string', component);
      assert.ok(exception.sha256?.length || exception.text?.length || exception.checked, component);
      for (const hash of exception.sha256 ?? []) assert.match(hash, /^[0-9a-f]{64}$/, component);
    }
  });

  test('a component outside the list stops the notices unless an exception that still matches reviewed it', () => {
    const bundle = scratch();
    for (const [file, text] of [['roster/LICENSE', 'MIT License\n...'], ['other/LICENSE', 'BSD'], ['gcc/RUNTIME.LIBRARY.EXCEPTION', 'GCC RUNTIME LIBRARY EXCEPTION'],
      ['gcc/GPL-3', 'GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007']]) write(path.join(bundle, file), text);
    const read = (file: string) => fs.readFileSync(path.join(bundle, file));
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const exceptions = {...REVIEWED_EXCEPTIONS,
      'Roster CLIs': {...REVIEWED_EXCEPTIONS['Roster CLIs'], sha256: [hash('MIT License\n...')]},
      'openssl (C library in the cryptography wheel)': {...REVIEWED_EXCEPTIONS['openssl (C library in the cryptography wheel)'], sha256: [hash('BSD')]}};
    const ok = applyLicencePolicy([
      {component: 'Roster CLIs', version: '1', licence: 'see the text', files: ['roster/LICENSE']},
      {component: 'system library libgcc_s.so.1', version: '14', licence: 'see the text', files: ['gcc/RUNTIME.LIBRARY.EXCEPTION', 'gcc/GPL-3']},
      {component: 'openssl (C library in the cryptography wheel)', version: '4.0.3', licence: 'not stated', files: ['other/LICENSE']},
    ], read, exceptions);
    assert.deepEqual(ok.problems, []);
    assert.deepEqual(ok.records.map((r: {licence: string}) => r.licence), ['MIT', 'GPL-3.0-or-later WITH GCC-exception-3.1', 'Apache-2.0']);
    assert.match(ok.records[0].note, /licence reviewed: optional\/roster\/LICENSE is the MIT licence/);
    const refused = applyLicencePolicy([
      {component: 'Python package x', version: '1', licence: 'see the text', files: ['other/LICENSE']},
      {component: 'Roster CLIs', version: '1', licence: 'see the text', files: ['other/LICENSE']},
      {component: 'system library libgcc_s.so.1', version: '14', licence: 'see the text', files: ['gcc/RUNTIME.LIBRARY.EXCEPTION']},
      {component: 'openssl (C library in the cryptography wheel)', version: '1.1.1w', licence: 'not stated', files: ['other/LICENSE']},
    ], read, exceptions);
    assert.equal(refused.problems.length, 4, refused.problems.join('\n'));
    assert.match(refused.problems[0], /^Python package x: licence "see the text" is not an SPDX expression/);
    assert.match(refused.problems[1], /^Roster CLIs: reviewed exception: licence text is not the reviewed one \(SHA-256\)/);
    assert.match(refused.problems[2], /GNU GENERAL PUBLIC LICENSE/);
    assert.match(refused.problems[3], /version 1\.1\.1w is not the reviewed one/);
    assert.throws(() => writeNotices(bundle, [{component: 'c', version: '1', licence: 'GPL-3.0-only', files: ['other/LICENSE']}],
      {sourceUrl: 'https://example.invalid/x', revision: 'abc'}), /c: licence "gpl-3\.0-only" is not allowed/);
  });

  test('a reviewed exception stops applying to another label, version or text, or without its check', () => {
    const bundle = scratch();
    write(path.join(bundle, 'sqlite.txt'), 'The author disclaims copyright to this source code. In place of a legal notice... public domain');
    write(path.join(bundle, 'node.txt'), 'Node.js is licensed for use as follows:\n\n"""\nCopyright Node.js contributors.');
    const read = (file: string) => fs.readFileSync(path.join(bundle, file));
    const problems = (record: object) => applyLicencePolicy([record], read).problems;
    const sqlite = {component: 'SQLite (in CPython)', version: '3.47.1', licence: 'public domain', files: ['sqlite.txt']};
    assert.match(problems(sqlite).join('\n'), /^SQLite \(in CPython\): reviewed exception: licence text is not the reviewed one \(SHA-256\)$/);
    assert.match(problems({...sqlite, licence: 'GPL-2.0-only'}).join('\n'), /label "GPL-2\.0-only" is not the reviewed "public domain"/);
    assert.match(problems({...sqlite, version: '3.48.0'}).join('\n'), /version 3\.48\.0 is not the reviewed one/);
    const lzma = {component: 'liblzma (XZ Utils) (in CPython)', version: '5.6.1', licence: 'public domain', files: ['sqlite.txt']};
    assert.match(problems(lzma).join('\n'), /version 5\.6\.1 is not the reviewed one/);
    const node = {component: 'Node.js', version: 'v24.11.1', licence: 'SSPL-1.0', files: ['node.txt']};
    assert.match(problems(node).join('\n'), /label "SSPL-1\.0" is not the reviewed "MIT, and the licences/);
    assert.match(problems(node).join('\n'), /licence text is not the reviewed one/);
    const vendored = {component: 'Web libraries vendored in static/vendor', version: 'per file', licence: 'per file, see THIRD_PARTY.md', files: ['node.txt']};
    assert.deepEqual(problems({...vendored, checked: 'tools/check-third-party.mjs'}), []);
    assert.match(problems(vendored).join('\n'), /tools\/check-third-party\.mjs did not check it/);
  });
});

describe('the vendored web libraries of a bundle', () => {
  function app(section: string) {
    const bundle = scratch();
    write(path.join(bundle, 'app/static/vendor/lib.js'), '// lib\n');
    write(path.join(bundle, 'app/LICENSES/lib.txt'), 'MIT text\n');
    write(path.join(bundle, 'app/static/vendor/THIRD_PARTY.md'), `# Vendored\n\n## lib\n\nFiles: lib.js\nLicense-File: LICENSES/lib.txt\n${section}`);
    return bundle;
  }
  const repo = path.resolve(import.meta.dirname, '..');

  test('pass tools/check-third-party.mjs in app/, which the record states', () => {
    const vendored = otherComponents(app('License: MIT\n'), repo).find((r: {component: string}) => r.component.startsWith('Web libraries'));
    assert.equal(vendored.checked, 'tools/check-third-party.mjs');
  });

  test('a library outside the allowed licences stops the build', () => {
    assert.throws(() => otherComponents(app('License: SSPL-1.0\n'), repo), /vendored web libraries of app\/ fail tools\/check-third-party\.mjs/);
  });
});
