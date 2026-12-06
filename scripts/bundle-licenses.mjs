// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The third-party notices of a bundle (scripts/build-bundle.sh): finds every component the bundle
// embeds, copies the licence texts that are not already in the bundle into licenses/, writes
// licenses/SOURCE (where the corresponding source is) and the index licenses/THIRD-PARTY.md, and
// fails when a component has no licence text or a licence that scripts/bundle/licence-policy.mjs does
// not allow. Run on the build system with the bundle's Node:
//   node bundle-licenses.mjs --bundle DIR --revision REV --source-url URL --source-root DIR
//     --ocaml-root DIR [--opam-switch SWITCH] [--dirty]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {copyInto, filesUnder, licenceFiles, rel, run} from './bundle/licence-files.mjs';
import {applyLicencePolicy} from './bundle/licence-policy.mjs';

// OCaml packages whose source tree vendors C code with its own licence, shipped beside theirs. The
// C files of mirage-crypto named here hold the only copy of their notice (Vincent Hanquez's
// BSD-2-Clause, Thomas Pornin's MIT from BearSSL), which a binary distribution must reproduce: they
// are shipped unmodified.
export const VENDORED = {uring: ['vendor/liburing/LICENSE', 'vendor/liburing/COPYING', 'vendor/liburing/COPYING.GPL'],
  'mirage-crypto': ['src/native/bitfn.h', 'src/native/ghash_ctmul.c']};
// The native programs, as dune targets under ocaml/, and their names in the bundle.
export const NATIVE_TARGETS = {
  'bin/mesh_ptyhost_main.exe': 'mesh-ptyhost', 'bin/mesh_board_mcp_main.exe': 'mesh-board-mcp',
  'bin/mesh_read_main.exe': 'mesh-read', 'platform/cli/mesh_platform_main.exe': 'mesh-platform',
  'bin/mesh_history_main.exe': 'mesh-history', 'bin/mesh_logout_all_main.exe': 'mesh-logout-all',
  'bin/mesh_open_main.exe': 'mesh-open', 'bin/mesh_profile_main.exe': 'mesh-profile',
  'work_read/bin/work_read_main.exe': 'work-read', 'work_mcp/bin/work_mcp_main.exe': 'work-mcp',
  'work_write/bin/work_write_main.exe': 'work-write', 'web/mesh_web_main.exe': 'mesh-web',
  'bin/mesh_attach_main.exe': 'mesh-attach', 'bin/mesh_event_main.exe': 'mesh-event', 'bin/mesh_rename_main.exe': 'mesh-rename',
};

// ---- OCaml: the opam packages linked into each native program, from dune's link rules.

function opamLinked(options) {
  const switchArgs = options.opamSwitch ? ['--switch', options.opamSwitch] : [];
  // Plain output whatever the caller's colour settings (the macOS release job sets OPAMCOLOR=always):
  // a coloured `opam list` wraps package names in escape sequences that match nothing below.
  const plain = {env: {...process.env, OPAMCOLOR: 'never', CLICOLOR_FORCE: '', FORCE_COLOR: '0'}};
  const opam = (...args) => run('opam', [...args.slice(0, 1), ...switchArgs, ...args.slice(1)], plain).trim();
  const lib = opam('var', 'lib');
  const linked = new Map([['ocaml', new Set(Object.values(NATIVE_TARGETS))]]);
  const archive = new RegExp(`${lib.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/\\s()"]+)/[^\\s()"]*\\.(cmxa|a)\\b`, 'g');
  for (const [target, program] of Object.entries(NATIVE_TARGETS)) {
    const rules = run('opam', ['exec', ...switchArgs, '--', 'dune', 'rules', '--root', options.ocamlRoot, '-r', target], plain);
    for (const match of rules.matchAll(archive)) {
      if (!linked.has(match[1])) linked.set(match[1], new Set());
      linked.get(match[1]).add(program);
    }
  }
  if (linked.size === 1) throw new Error('bundle: dune names no opam library linked into the native programs');
  return {opam, linked, doc: opam('var', 'doc')};
}

function opamMetadata(opam, packages) {
  const rows = new Map();
  for (const line of opam('list', '--installed', '--columns=name,version,license:', '--short', ...packages).split('\n')) {
    const match = /^(\S+)\s+(\S+)\s*(.*)$/.exec(line.trim());
    if (match) rows.set(match[1], {version: match[2], licence: [...match[3].matchAll(/"([^"]*)"/g)].map((m) => m[1]).join(', ')});
  }
  return rows;
}

// The opam package's source tree, by opam (checked against the opam repository's checksum).
function opamSource(opam, name, version, scratch) {
  const dir = path.join(scratch, `${name}.${version}`);
  if (!fs.existsSync(dir)) opam('source', `${name}.${version}`, `--dir=${dir}`);
  return dir;
}

export function ocamlComponents(bundle, options) {
  const {opam, linked, doc} = opamLinked(options);
  const metadata = opamMetadata(opam, [...linked.keys()]);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-opam-source-'));
  try {
    return [...linked].sort(([a], [b]) => a.localeCompare(b)).map(([name, programs]) => {
      const meta = metadata.get(name);
      if (!meta) throw new Error(`bundle: opam does not list the installed package ${name}`);
      const target = path.join(bundle, 'licenses', 'ocaml', name);
      let dir = path.join(doc, name);
      if (!licenceFiles(dir).length) dir = opamSource(opam, name, meta.version, scratch);
      const files = licenceFiles(dir).map((file) => copyInto(bundle, path.join(dir, file), path.join(target, file)));
      if (!files.length) throw new Error(`bundle: no licence text for the OCaml package ${name} ${meta.version}`);
      const vendored = (VENDORED[name] ?? []).map((file) => {
        const from = path.join(opamSource(opam, name, meta.version, scratch), file);
        if (!fs.existsSync(from)) throw new Error(`bundle: ${name} ${meta.version} has no ${file}`);
        return copyInto(bundle, from, path.join(target, file));
      });
      return {component: `OCaml package ${name}`, version: meta.version, licence: meta.licence || 'see the text',
        files: [...files, ...vendored], note: `linked into ${[...programs].sort().join(', ')}`};
    });
  } finally { fs.rmSync(scratch, {recursive: true, force: true}); }
}

// ---- Node: the runtime, the npm packages of the TSX compiler and the Go runtime of esbuild.

function goVersion(binary) {
  return /go1\.\d+(\.\d+)?/.exec(fs.readFileSync(binary).toString('latin1'))?.[0] ?? 'unknown';
}

function npmPackage(bundle, dir, sourceRoot) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  let files = licenceFiles(dir).map((file) => rel(bundle, path.join(dir, file)));
  let note = 'app/demo-compiler/node_modules';
  // esbuild's platform packages hold only its binary; the licence is the esbuild package's.
  if (!files.length && manifest.name.startsWith('@esbuild/')) {
    files = licenceFiles(path.join(dir, '../../esbuild')).map((file) => rel(bundle, path.join(dir, '../../esbuild', file)));
    note = 'the esbuild binary for this platform; its licence is the esbuild package\'s';
  }
  if (!files.length) throw new Error(`bundle: the npm package ${manifest.name} ships no licence file`);
  const records = [{component: `npm package ${manifest.name}`, version: manifest.version, licence: manifest.license ?? 'see the text', files, note}];
  const binary = path.join(dir, 'bin/esbuild');
  if (manifest.name.startsWith('@esbuild/') && fs.existsSync(binary)) {
    records.push({component: 'Go runtime and standard library (in esbuild)', version: goVersion(binary), licence: 'BSD-3-Clause',
      files: [copyInto(bundle, path.join(sourceRoot, 'scripts/bundle/notices/go.LICENSE'), path.join(bundle, 'licenses/go/LICENSE'))],
      note: 'statically linked into the esbuild binary'});
  }
  return records;
}

export function nodeComponents(bundle, sourceRoot) {
  const licence = path.join(bundle, 'runtime/node/LICENSE');
  if (!fs.existsSync(licence)) throw new Error('bundle: runtime/node/LICENSE is missing');
  const records = [{component: 'Node.js', version: process.version, licence: 'MIT, and the licences of its dependencies listed in the text',
    files: [rel(bundle, licence)], note: 'runtime/node'}];
  const modules = path.join(bundle, 'app/demo-compiler/node_modules');
  const dirs = fs.existsSync(modules) ? fs.readdirSync(modules).filter((name) => !name.startsWith('.')).flatMap((name) => name.startsWith('@')
    ? fs.readdirSync(path.join(modules, name)).map((sub) => path.join(modules, name, sub)) : [path.join(modules, name)]) : [];
  return [...records, ...dirs.sort().flatMap((dir) => npmPackage(bundle, dir, sourceRoot))];
}

// ---- The rest: the optional Roster, the vendored web libraries, the copied system libraries.

// The vendored web libraries pass the same check as the repository's (tools/check-third-party.mjs), on app/.
function checkVendored(bundle, sourceRoot) {
  try {
    run(process.execPath, [path.join(sourceRoot, 'tools/check-third-party.mjs'), path.join(bundle, 'app')], {stdio: 'pipe'});
  } catch (error) {
    throw new Error(`bundle: the vendored web libraries of app/ fail tools/check-third-party.mjs:\n${error.stdout ?? ''}${error.stderr ?? error.message}`);
  }
  return 'tools/check-third-party.mjs';
}

// The SQLite compiled into mesh-history and mesh-web (scripts/build-sqlite.sh): the amalgamation of
// scripts/bundle/sqlite.sha256, whose file name carries the version as XXYYZZ00 (3540100 is 3.54.1).
export function sqliteComponent(bundle, sourceRoot) {
  const pin = fs.readFileSync(path.join(sourceRoot, 'scripts/bundle/sqlite.sha256'), 'utf8');
  const digits = /sqlite-amalgamation-(\d)(\d\d)(\d\d)00\.zip/.exec(pin);
  if (!digits) throw new Error('bundle: scripts/bundle/sqlite.sha256 names no SQLite amalgamation');
  return {component: 'SQLite (in mesh-history and mesh-web)', version: `${digits[1]}.${Number(digits[2])}.${Number(digits[3])}`,
    licence: 'public domain',
    files: [copyInto(bundle, path.join(sourceRoot, 'scripts/bundle/notices/sqlite.LICENSE'), path.join(bundle, 'licenses/sqlite/LICENSE'))],
    note: 'the pinned amalgamation (scripts/bundle/sqlite.sha256), statically linked into bin/mesh-history and libexec/mesh-web'};
}

// The GMP compiled into mesh-web (scripts/build-gmp.sh, for zarith): the release of
// scripts/bundle/gmp.sha256, its version from the archive name (gmp-6.3.0.tar.xz), with the licence
// texts of that release, copied unmodified into scripts/bundle/notices/gmp/: README states the
// choice between the two licences, COPYING.LESSERv3 is the LGPL, COPYINGv3 the GPL it builds on,
// COPYINGv2 the GPL version 2.
export const GMP_TEXTS = ['README', 'COPYING.LESSERv3', 'COPYINGv3', 'COPYINGv2'];
export function gmpComponent(bundle, sourceRoot) {
  const pin = fs.readFileSync(path.join(sourceRoot, 'scripts/bundle/gmp.sha256'), 'utf8');
  const version = /\/gmp-(\d+\.\d+\.\d+)\.tar\.xz$/.exec(pin.trim())?.[1];
  if (!version) throw new Error('bundle: scripts/bundle/gmp.sha256 names no GMP release');
  return {component: 'GMP (in mesh-web)', version, licence: 'LGPL-3.0-or-later OR GPL-2.0-or-later',
    files: GMP_TEXTS.map((name) => copyInto(bundle, path.join(sourceRoot, 'scripts/bundle/notices/gmp', name), path.join(bundle, 'licenses/gmp', name))),
    note: 'the pinned release (scripts/bundle/gmp.sha256), statically linked into libexec/mesh-web through zarith; licenses/SOURCE names its source'};
}

export function otherComponents(bundle, sourceRoot) {
  const records = [];
  const roster = path.join(bundle, 'optional/roster');
  if (fs.existsSync(roster)) {
    const manifest = JSON.parse(fs.readFileSync(path.join(roster, 'package.json'), 'utf8'));
    records.push({component: 'Roster CLIs', version: manifest.version, licence: manifest.license ?? 'see the text',
      files: licenceFiles(roster).map((file) => rel(bundle, path.join(roster, file))), note: 'optional/roster'});
  }
  records.push({component: 'Web libraries vendored in static/vendor', version: 'per file', licence: 'per file, see THIRD_PARTY.md',
    files: ['app/static/vendor/THIRD_PARTY.md'], note: 'their licence texts are in app/LICENSES/', checked: checkVendored(bundle, sourceRoot)});
  records.push(sqliteComponent(bundle, sourceRoot), gmpComponent(bundle, sourceRoot));
  const libs = path.join(bundle, 'licenses/lib');
  for (const name of fs.existsSync(libs) ? fs.readdirSync(libs).sort() : []) {
    const dir = path.join(libs, name);
    const [packageName, version] = fs.readFileSync(path.join(dir, 'PACKAGE'), 'utf8').trim().split(' ');
    const source = path.join(dir, 'SOURCE');
    records.push({component: `system library ${name}`, version: version ?? 'see the package', licence: 'see the text',
      files: filesUnder(dir).filter((file) => !['PACKAGE', 'SOURCE'].includes(path.basename(file))).map((file) => rel(bundle, file)),
      note: `lib/${name}, from the package ${packageName}${fs.existsSync(source) ? `; ${rel(bundle, source)} names its source` : ''}`});
  }
  return records;
}

// ---- The index and the source statement.

export function sourceStatement(options) {
  const local = options.dirty ? ' This build also included local changes that are not part of that revision.' : '';
  return `session-mesh is free software under the GNU Affero General Public License, version 3 or later
(licenses/LICENSE, licenses/NOTICE). This bundle was built from

  ${options.sourceUrl}
  revision ${options.revision}
${local ? `\n${local.trim()}\n` : ''}
app/ holds the files of that revision except tests/, .github/ and ocaml/. The native programs
libexec/mesh-ptyhost, bin/mesh-board-mcp, bin/mesh-read, bin/mesh-platform, bin/mesh-history,
bin/mesh-logout-all, bin/mesh-open, bin/mesh-profile, bin/work-read, bin/work-mcp, bin/work-write, bin/mesh-attach,
bin/mesh-event, bin/mesh-rename and libexec/mesh-web are built from ocaml/
at that revision, with the opam packages listed in THIRD-PARTY.md. bin/mesh-history and libexec/mesh-web contain the
SQLite amalgamation whose URL and SHA-256 are in scripts/bundle/sqlite.sha256 of the repository
(built by scripts/build-sqlite.sh), and libexec/mesh-web contains, statically linked, the unmodified GMP release
whose URL and SHA-256 are in scripts/bundle/gmp.sha256 (built by scripts/build-gmp.sh): building
from these sources relinks it with any other GMP. The corresponding source is the repository at that revision:

  git clone ${options.sourceUrl}
  git -C ${path.basename(options.sourceUrl).replace(/\.git$/, '')} checkout ${options.revision}
`;
}

const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');

function isJson(text) {
  try { return typeof JSON.parse(text) === 'object'; } catch { return false; }
}

// The problem of one licence file of a component: missing, empty, outside the bundle, or a JSON
// document (a bill of materials names a licence, it does not carry its text).
function fileProblem(bundle, file) {
  const full = path.resolve(bundle, file);
  const inside = full.startsWith(path.resolve(bundle) + path.sep);
  const stat = inside && fs.existsSync(full) ? fs.lstatSync(full) : null;
  if (!stat?.isFile() || stat.size === 0) return `${file} is not a non-empty file of the bundle`;
  if (/\.json$/i.test(file) || isJson(fs.readFileSync(full, 'utf8'))) return `${file} is a JSON document, not a licence text`;
  return null;
}

// Every component must name at least one file, and each file must be a non-empty regular file of
// the bundle that is not JSON: the problems, one line each (none when the index is complete).
export function indexProblems(bundle, records) {
  const problems = [];
  for (const record of records) {
    if (!record.files?.length) problems.push(`${record.component}: no licence file`);
    for (const file of record.files ?? []) {
      const problem = fileProblem(bundle, file);
      if (problem) problems.push(`${record.component}: ${problem}`);
    }
  }
  return problems;
}

export function renderIndex(records) {
  const rows = records.map((r) => `| ${cell(r.component)} | ${cell(r.version)} | ${cell(r.licence)} | ${r.files.map((f) => `\`${cell(f)}\``).join('<br>')} | ${cell(r.note ?? '')} |`);
  return `# Third-party components of this bundle

Each component the bundle embeds, its version, its licence and the files of the bundle that hold
its licence text (paths from the bundle's root). licenses/SOURCE says where the corresponding
source of session-mesh and its native programs is.

| Component | Version | Licence | Licence text | Notes |
|---|---|---|---|---|
${rows.join('\n')}
`;
}

// Writes licenses/SOURCE and licenses/THIRD-PARTY.md, or fails when a component has no licence text
// or a licence outside scripts/bundle/licence-policy.mjs.
export function writeNotices(bundle, records, options) {
  const read = (file) => { try { return fs.readFileSync(path.resolve(bundle, file)); } catch { return Buffer.alloc(0); } };
  const policy = applyLicencePolicy(records, read);
  const problems = [...indexProblems(bundle, records), ...policy.problems];
  if (problems.length) throw new Error(`bundle: incomplete or refused third-party notices:\n${problems.join('\n')}`);
  fs.writeFileSync(path.join(bundle, 'licenses/SOURCE'), sourceStatement(options));
  fs.writeFileSync(path.join(bundle, 'licenses/THIRD-PARTY.md'), renderIndex(policy.records));
}

function parseArguments(argv) {
  const options = {dirty: false};
  const names = {'--bundle': 'bundle', '--revision': 'revision', '--source-url': 'sourceUrl',
    '--ocaml-root': 'ocamlRoot', '--opam-switch': 'opamSwitch', '--source-root': 'sourceRoot'};
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--dirty') { options.dirty = true; continue; }
    const name = names[argv[index]];
    if (!name || argv[index + 1] === undefined) throw new Error(`bundle-licenses: unexpected argument ${argv[index]}`);
    options[name] = argv[++index];
  }
  for (const name of ['bundle', 'revision', 'sourceUrl', 'ocamlRoot', 'sourceRoot']) {
    if (!options[name]) throw new Error(`bundle-licenses: --${name} is required`);
  }
  return options;
}

export async function main(argv) {
  const options = parseArguments(argv);
  const bundle = path.resolve(options.bundle);
  const records = [
    {component: 'session-mesh', version: options.revision, licence: 'AGPL-3.0-or-later', files: ['licenses/LICENSE', 'licenses/NOTICE'],
      note: 'app/ and the native programs; licenses/SOURCE names the source'},
    ...ocamlComponents(bundle, options), ...nodeComponents(bundle, options.sourceRoot), ...otherComponents(bundle, options.sourceRoot),
  ];
  writeNotices(bundle, records, options);
  return records.length;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    console.log(`bundle: ${await main(process.argv.slice(2))} components in licenses/THIRD-PARTY.md`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
