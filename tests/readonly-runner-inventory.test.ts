// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import test from 'node:test';
import {createInventoryEnvelope, parseAllowedSessions, parseLocalInventory, parseSelection} from
  '../backend/readonly-runner/managed-inventory.ts';

const one = {name: 'codex-session', created: 1_800_000_000.125};
const two = {name: 'claude-session', created: 1_800_000_000.875};

test('managed inventory exposes only bounded exact identities', () => {
  assert.deepEqual(parseAllowedSessions([one, two]), [one, two]);
  assert.deepEqual(parseAllowedSessions(undefined), []);
  assert.deepEqual(parseLocalInventory([{...one, pid: 12, cwd: '/private', activity: 1, attached: 0, meta: {}}]), [one]);
  assert.equal(createInventoryEnvelope([one, two]), JSON.stringify({v: 2, t: 'inventory', sessions: [one, two]}));
});

test('managed inventory rejects malformed, duplicate, or overlarge identities', () => {
  assert.throws(() => parseAllowedSessions([{...one, created: 0}]), /managed_config_invalid/);
  assert.throws(() => parseAllowedSessions([{...one, created: Number.NaN}]), /managed_config_invalid/);
  assert.throws(() => parseAllowedSessions([one, one]), /managed_config_invalid/);
  assert.throws(() => parseLocalInventory([two, null]), /pty_inventory_reply_invalid/);
  assert.throws(() => parseAllowedSessions(Array.from({length: 257}, (_, i) => ({name: `s${i}`, created: i + 1}))),
    /managed_config_invalid/);
});

test('selection must match an exact identity in the scoped inventory', () => {
  assert.deepEqual(parseSelection({v: 2, t: 'select', ...one}, [one, two]), one);
  assert.equal(parseSelection({v: 2, t: 'select', name: one.name, created: one.created + 1}, [one, two]), null);
  assert.equal(parseSelection({v: 2, t: 'select', ...one, input: 'forbidden'}, [one]), null);
  assert.equal(parseSelection({v: 1, t: 'select', ...one}, [one]), null);
});

test('owner display includes only exact live rows and safe fields', async t => {
  const {ownerWorkspace} = await import('../backend/readonly-runner/owner-workspace.ts');
  const {mkdtemp, writeFile, rm} = await import('node:fs/promises');
  const dir = await mkdtemp((await import('node:os')).tmpdir() + '/mesh-display-');
  t.after(() => rm(dir, {recursive: true, force: true}));
  const save = (file: string, value: unknown) => writeFile(dir + '/' + file, JSON.stringify(value));
  await save('sessions-snapshot.json', {live: [{...one, cwd: '/root/src/example', cmd: 'hidden',
    org: {rank: 3, label: 'Review', folder: 'Today'}, agent: {type: 'codex', session_id: 'private-id'}}, two]});
  await save('mesh.json', {order: [one.name], sessions: {[one.name]: {created: 1, label: 'stale'}}});
  await save('pinned-sessions.json', [{agent: 'codex', id: 'private-id'}]);
  await save('projects.json', {projects: [{title: 'Other', folders: ['/root/s/']}, {title: 'Build', folders: ['/root/src/']}]});
  assert.deepEqual(await ownerWorkspace(dir, [one, {...one, created: 1}]), [
    {label: 'Review', rank: 3, folder: 'Today', pinned: true, agent: 'codex', project: 'Build', directory: 'example'}, null]);
  const sessions = {[one.name]: {created: one.created, label: 'Pinned'}};
  await save('mesh.json', {sessions, order: [two.name, one.name]});
  await save('projects.json', {projects: [{title: 'Repo', repository: {local_path: '/root/src//'}}]});
  const [row] = await ownerWorkspace(dir, [one]);
  assert.equal(row?.label, 'Pinned');
  assert.equal(row?.rank, 1);
  assert.equal(row?.project, 'Repo');
  await save('mesh.json', {sessions, order: [two.name]});
  await save('projects.json', {projects: [{title: 'Root', folders: ['/']}]});
  const [fallback] = await ownerWorkspace(dir, [one]);
  assert.equal(fallback?.rank, 3);
  assert.equal(fallback?.project, 'Root');
  assert.equal((await ownerWorkspace(dir, [two]))[0]?.rank, -1);
});

test('owner project display prefers an exact local attachment and the nearest directory', async t => {
  const {ownerWorkspace} = await import('../backend/readonly-runner/owner-workspace.ts');
  const {mkdtemp, writeFile, rm} = await import('node:fs/promises');
  const dir = await mkdtemp((await import('node:os')).tmpdir() + '/mesh-display-');
  t.after(() => rm(dir, {recursive: true, force: true}));
  const display = async (projects: unknown[], workProject = '', machine_id = 'here') => {
    const live = [{...one, cwd: '/root/src/example', workProject}];
    await writeFile(dir + '/sessions-snapshot.json', JSON.stringify({live}));
    await writeFile(dir + '/projects.json', JSON.stringify({machine_id, projects}));
    return (await ownerWorkspace(dir, [one]))[0]?.project;
  };
  const root = {title: 'Root', folders: ['/']};
  const repo = {title: 'Repository', repository: {local_path: '/root/src//'}};
  const linked = {title: 'Linked', sessions: [{...one, machine_id: 'here'}]};
  const stale = {title: 'Stale', sessions: [{...one, machine_id: 'here', created: one.created - 1}]};
  const foreign = {title: 'Remote', sessions: [{...one, machine_id: 'elsewhere'}]};
  const member = (target: object, recorded_relation = 'active') => ({
    title: 'Membership', participations: [{id: 'p', recorded_relation, target}],
  });
  const exact = {kind: 'mesh', machine_id: 'here', ...one};
  assert.equal(await display([repo, member(exact)]), 'Membership');
  assert.equal(await display([repo, member(exact)], 'Task'), 'Task');
  assert.equal(await display([repo, member(exact)], '', ''), 'Repository');
  assert.equal(await display([repo, member({...exact, machine_id: 'elsewhere'})]), 'Repository');
  assert.equal(await display([repo, member({...exact, created: one.created - 1})]), 'Repository');
  assert.equal(await display([repo, member({...exact, kind: 'history'})]), 'Repository');
  for (const state of ['historical', 'saved'])
    assert.equal(await display([repo, member(exact, state)]), 'Repository');
  assert.equal(await display([repo, linked, member(exact)]), 'Repository');
  assert.equal(await display([repo, {...linked, ...member(exact)}]), 'Membership');
  assert.equal(await display([root, repo, linked]), 'Linked');
  assert.equal(await display([root, repo, linked], 'Task'), 'Task');
  assert.equal(await display([foreign, stale, root, repo]), 'Repository');
  assert.equal(await display([repo, root]), 'Repository');
  assert.equal(await display([linked, root], '', ''), 'Root');
  assert.equal(await display([linked, {...linked, title: 'Also linked'}, repo]), 'Repository');
  assert.equal(await display([repo, {title: 'Same folder', folders: ['/root/src']}]), '');
});
