// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {startTestPtyhost} from './helpers/managed-test-ptyhost.ts';
import {REPO, removeScratch, scratchHome} from './mesh-server-lib.ts';
import type {Front} from './web-front-lib.ts';

const roadmap = process.env.MESH_PROJECT_ROSTER_CLI;
const pipeline = process.env.MESH_PROJECT_ROSTER_PIPELINE_CLI;
const configured = Boolean(roadmap && pipeline);

test('mesh-web reads complete Unicode artifacts and refuses stale and cross-board references', {
  skip: !configured && !process.env.MESH_REQUIRE_PROJECT_ARTIFACTS
    ? 'optional public Roster roadmap and pipeline readers are not configured' : false,
  timeout: 90000,
}, async () => {
  assert.ok(roadmap && pipeline, 'set MESH_PROJECT_ROSTER_CLI and MESH_PROJECT_ROSTER_PIPELINE_CLI');
  const ptyhost = process.env.MESH_PTYHOST_CMD;
  assert.ok(ptyhost && path.isAbsolute(ptyhost), 'set MESH_PTYHOST_CMD to the native PTY host executable');
  const {startFront} = await import('./web-front-lib.ts');
  const where = await scratchHome('artifact-http.', {
    MESH_PROJECT_ROSTER_CLI: roadmap,
    MESH_PROJECT_ROSTER_PIPELINE_CLI: pipeline,
    MESH_PROJECT_OBSERVATION_RUNTIME: process.execPath,
    MESH_PROJECT_OBSERVATION_ENTRY: path.join(REPO, 'tools/project-observation.mjs'),
  });
  let host: ReturnType<typeof startTestPtyhost> | undefined;
  let front: Front | undefined;
  try {
    const home = fs.realpathSync(where.home);
    const machine = randomUUID();
    const token = randomBytes(32).toString('hex');
    fs.mkdirSync(where.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(where.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    fs.writeFileSync(path.join(where.confDir, 'projects.json'), JSON.stringify({
      kind: 'mesh-project-config', schema_version: 1, machine_id: machine, projects: [],
    }), {mode: 0o600});

    const root = path.join(home, 'pipeline');
    const document = '\ufeff# Synthetic native artifact\n' + 'café 🌍 中文 <script>inert()</script>\n'.repeat(6700);
    const documentPath = path.join(root, 'specs', 'reader.md');
    fs.mkdirSync(path.dirname(documentPath), {recursive: true});
    fs.writeFileSync(documentPath, document);

    host = startTestPtyhost([ptyhost], {cwd: REPO, env: where.env, stdio: 'ignore'},
      path.join(where.home, 'run', 'session-mesh', 'ptyhost.sock'));
    await host.ready;
    // With no Python backend running, any forwarding would fail instead of serving this API.
    front = await startFront(where.env, where.port);
    const call = async (endpoint: string, body: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${where.port}${endpoint}`, {
        method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text);
    };
    const project = (body: Record<string, unknown>) => call('/api/projects/v1', {version: 1, ...body});
    const artifact = (body: Record<string, unknown>) => call('/api/projects/artifacts/v1', body);
    const caps = await project({op: 'project_capabilities'});
    const list = await project({op: 'project_list'});
    assert.equal(list.status, 'ok');
    assert.equal(list.machine_id, machine);
    const id = randomUUID();
    const created = await project({op: 'project_create', boot: caps.boot, expected_revision: list.revision,
      request_id: id, project: {title: 'Native artifact reader'}});
    assert.equal(created.status, 'ok', JSON.stringify(created));

    const sourceId = 'reader-source';
    const configure = async (revision: string, selector: Record<string, string>) => {
      const result = await project({op: 'project_settings', boot: caps.boot, expected_revision: revision,
        request_id: randomUUID(), project_id: id, patch: {
          source_changes: [{type: 'put', id: sourceId, kind: 'roster', label: 'Synthetic evidence', selector}],
          observation: {repository: false, source_ids: [sourceId]},
        }});
      assert.equal(result.status, 'ok', JSON.stringify(result));
      return {boot: caps.boot, machine_id: machine, project_id: id, source_id: sourceId, revision: result.revision};
    };

    const scope = await configure(created.revision, {kind: 'pipeline', root, task: 'reader'});
    const listing = await artifact({...scope, kind: 'artifact-list'});
    assert.equal(listing.status, 'ok', JSON.stringify(listing));
    const item = listing.artifact.data.items.find((entry: {kind: string}) => entry.kind === 'spec');
    assert.ok(item, 'the pipeline must list its specification');
    const original = Buffer.from(document);
    assert.equal(item.body.total_bytes, original.length);
    assert.ok(original.length > 131072);
    const read = {...scope, kind: 'artifact-read', ref: item.body.ref};
    const chunks: Buffer[] = [];
    let cursor: string | undefined;
    let offset = 0;
    for (let page = 0; page < 10; page++) {
      const reply = await artifact({...read, cursor});
      assert.equal(reply.status, 'ok', JSON.stringify(reply));
      const data = reply.artifact.data;
      assert.equal(data.ref, item.body.ref);
      assert.equal(data.sha256, item.body.sha256);
      assert.equal(data.total_bytes, original.length);
      assert.equal(data.range.start, offset);
      const chunk = Buffer.from(data.text);
      chunks.push(chunk);
      offset += chunk.length;
      assert.equal(data.range.end, offset);
      if (data.eof) {
        assert.equal(data.next_cursor, null);
        cursor = undefined;
        break;
      }
      assert.ok(data.next_cursor && data.next_cursor !== cursor);
      cursor = data.next_cursor;
    }
    assert.equal(cursor, undefined, 'the reader must reach EOF');
    assert.ok(chunks.length > 1);
    const assembled = Buffer.concat(chunks);
    assert.ok(assembled.equals(original), 'the assembled Unicode body must match its original bytes');
    assert.equal(createHash('sha256').update(assembled).digest('hex'), item.body.sha256);

    fs.writeFileSync(documentPath, 'changed');
    const stale = await artifact(read);
    assert.equal(stale.status, 'refused', JSON.stringify(stale));
    assert.equal(stale.code, 'stale-reference');
    assert.ok(!('artifact' in stale));

    const boardDocument = '# Same synthetic body on both boards 🌍\n';
    const boards = ['first', 'second'].map(board => {
      const boardRoot = path.join(home, board);
      execFileSync(roadmap, ['init', boardRoot, '--id', board], {env: where.env, stdio: 'pipe', timeout: 5000});
      const contract = path.join(boardRoot, 'roadmap.json');
      const contents = JSON.parse(fs.readFileSync(contract, 'utf8'));
      contents.tasks = [{id: 'VA', objective: 'Synthetic board'}];
      fs.writeFileSync(contract, JSON.stringify(contents));
      const specs = path.join(boardRoot, 'tasks', 'VA', 'specs');
      fs.mkdirSync(specs, {recursive: true});
      fs.writeFileSync(path.join(specs, 'board-reader.md'), boardDocument);
      return boardRoot;
    });
    const first = await configure(scope.revision, {kind: 'board', path: boards[0]!});
    const listBoard = async (board: typeof first) => {
      const reply = await artifact({...board, kind: 'artifact-list', roadmap_task_id: 'VA'});
      assert.equal(reply.status, 'ok', JSON.stringify(reply));
      const spec = reply.artifact.data.items.find((entry: {kind: string}) => entry.kind === 'spec');
      assert.ok(spec, 'the board must list its specification');
      return spec.body.ref;
    };
    const ref = await listBoard(first);
    const readBoard = {kind: 'artifact-read', roadmap_task_id: 'VA'};
    const local = await artifact({...first, ...readBoard, ref});
    assert.equal(local.status, 'ok', JSON.stringify(local));
    assert.equal(local.artifact.data.text, boardDocument);

    const second = await configure(first.revision, {kind: 'board', path: boards[1]!});
    const secondRef = await listBoard(second);
    const otherLocal = await artifact({...second, ...readBoard, ref: secondRef});
    assert.equal(otherLocal.status, 'ok', JSON.stringify(otherLocal));
    assert.equal(otherLocal.artifact.data.text, boardDocument);
    const crossed = await artifact({...second, ...readBoard, ref});
    assert.equal(crossed.status, 'refused', JSON.stringify(crossed));
    assert.equal(crossed.code, 'stale-reference');
    assert.ok(!('artifact' in crossed));
  } finally {
    try { await front?.stop(); } finally {
      try { await host?.stop(); } finally { removeScratch(where.scratch); }
    }
  }
});
