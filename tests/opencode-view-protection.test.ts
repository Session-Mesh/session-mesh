// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Exercise the document deny list of the native view policy (MESH_VIEW_PROBE) with synthetic OpenCode
// databases, never actual credentials: the default database, a profile's database, an OPENCODE_DB override
// (absolute and relative to the data directory), their -wal and -shm files, a hard link and a symbolic link
// to them, and auth.json are refused; an ordinary file beside them is not. That the native mode refuses
// documents when the account helper gives no usable inventory is checked by the dune tests of
// ocaml/web (view_accounts_test.ml, "native mode, refused").
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {nativeProbe} from './native-probe.ts';
import {REPO} from './mesh-server-lib.ts';

const PROBE = nativeProbe('MESH_VIEW_PROBE');
const SUFFIXES = ['', '-wal', '-shm'];

function denied(home: string, extra: Record<string, string>, ops: object[]): unknown[] {
  const conf = path.join(home, 'conf');
  const request = {home, conf, now: 1_700_000_000, token: 'synthetic', static: path.join(REPO, 'static'),
    monaco: path.join(REPO, 'static'), scratch: home, ops};
  return JSON.parse(execFileSync(PROBE, [], {cwd: home, input: JSON.stringify(request), encoding: 'utf8',
    env: {PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', ...extra}}));
}

test('OpenCode data files are protected by path and identity', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-view-protection-')));
  try {
    fs.mkdirSync(path.join(home, 'conf'));
    const data = path.join(home, 'custom-data');
    const profile = path.join(home, 'profile-data');
    const override = path.join(home, 'other', 'custom.db');
    const databases = [path.join(data, 'opencode', 'opencode.db'), path.join(profile, 'opencode', 'opencode.db'), override];
    for (const db of databases) {
      fs.mkdirSync(path.dirname(db), {recursive: true});
      for (const suffix of SUFFIXES) fs.writeFileSync(db + suffix, 'synthetic');
    }
    const ordinary = path.join(profile, 'opencode', 'notes.txt');
    fs.writeFileSync(ordinary, 'ordinary');
    const hardlink = path.join(home, 'hardlink.db');
    fs.linkSync(databases[0], hardlink);
    const symlink = path.join(home, 'symlink.db');
    fs.symlinkSync(databases[1], symlink);
    const auth = path.join(data, 'opencode', 'auth.json');
    fs.writeFileSync(auth, 'synthetic');

    const files = databases.flatMap(db => SUFFIXES.map(suffix => db + suffix));
    const checked = [...files, hardlink, symlink, auth, ordinary];
    const answers = denied(home, {XDG_DATA_HOME: data, OPENCODE_DB: override},
      [{op: 'deny_account_files', folders: [profile]}, ...checked.map(file => ({op: 'denied', path: file}))]);
    assert.deepEqual(answers.slice(1), [...files.map(() => true), true, true, true, false],
      JSON.stringify(Object.fromEntries(checked.map((file, i) => [path.relative(home, file), answers[i + 1]]))));

    const relative = path.join(data, 'opencode', 'subdir', 'custom.db');
    fs.mkdirSync(path.dirname(relative));
    for (const suffix of SUFFIXES) fs.writeFileSync(relative + suffix, 'synthetic');
    assert.deepEqual(denied(home, {XDG_DATA_HOME: data, OPENCODE_DB: 'subdir/custom.db'},
      SUFFIXES.map(suffix => ({op: 'denied', path: relative + suffix}))), [true, true, true]);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});
