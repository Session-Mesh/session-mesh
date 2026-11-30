// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The Version section of the Configuration dialog: the release and revision the server reports,
// and the page's own version compared with the one the server serves now.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildSections} from '../static/config-panel.ts';

const t = (key: string, params?: Record<string, string | number>) =>
  params === undefined ? key : `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')})`;

const rows = (raw: unknown, page?: string) => {
  const section = buildSections(raw, t, 'en', page).find((candidate) => candidate.id === 'version')!;
  return Object.fromEntries(section.rows.map((row) => [row.label, row.value]));
};

test('an installed release shows its tag, short revision, page and install folder', () => {
  const version = {client: 'aaaaaaaaaaaa', install_name: 'app', release: 'v0.2.0-nightly.20261129.2', revision: '0123456789ab'};
  assert.deepEqual(rows({version}, 'aaaaaaaaaaaa'), {
    'config.release': 'v0.2.0-nightly.20261129.2', 'config.revision': '0123456789ab',
    'config.page': 'aaaaaaaaaaaa — config.page.current', 'config.installName': 'app'});
});

test('a page older than the server says that a reload is needed and names the served version', () => {
  const version = {client: 'bbbbbbbbbbbb', install_name: 'app', release: 'v0.2.0', revision: null};
  const page = rows({version}, 'aaaaaaaaaaaa')['config.page'];
  assert.equal(page, 'aaaaaaaaaaaa — config.page.stale(server=bbbbbbbbbbbb)');
});

test('a source checkout is development; missing or mistyped values are unknown, never guessed', () => {
  assert.equal(rows({version: {client: 'a', release: 'development', revision: null}}, 'a')['config.release'], 'config.development');
  const unknown = rows({version: {client: 7, release: 3, revision: ['x'], install_name: ''}});
  assert.deepEqual(unknown, {'config.release': 'config.unknown', 'config.revision': 'config.unknown',
    'config.page': 'config.unknown', 'config.installName': 'config.unknown'});
});
