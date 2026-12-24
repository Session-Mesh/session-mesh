// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// "codex" and "codex-yolo" are separate launch presets of the same agent:
// - launch settings enable each one separately, both for the owner's /api/new and for the
//   session requests agents make;
// - an agent needs dedicated consent for each YOLO launch or an explicit delegation;
// - the owner's confirmation dialog names a preset by its form label, not its internal id.
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, test} from 'node:test';
import {REPO, runServer, scratchHome, stopServer} from './mesh-server-lib.ts';
import {ptyhostArgv} from './ptyhost-command.ts';
import {waitFor} from './ptyhost-wire-lib.ts';
import {createSessionRequestGate, setTranslator} from '../static/pane-actions.ts';

type Running = {output: () => string; base: string; home: string; scratch: string; server: ChildProcess; host: ChildProcess; token: () => string};
const running: Running[] = [];
const bins: string[] = [];

after(async () => {
  for (const mesh of running) {
    mesh.host.kill('SIGKILL');
    await stopServer(mesh.server);
    fs.rmSync(mesh.scratch, {recursive: true, force: true});
  }
  for (const bin of bins) fs.rmSync(bin, {recursive: true, force: true});
});

/** A mesh whose launch settings enable only `enabled`, with a fake `codex` that records its token. */
async function meshWith(enabled: string[]): Promise<Running> {
  // Before the server starts: a missing host must fail the test, not leave a server running.
  const [hostCommand, ...hostArguments] = ptyhostArgv();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-codex-guard-'));
  bins.push(bin);
  fs.writeFileSync(path.join(bin, 'codex'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > ./launch-arguments\nprintf "%s" "$MESH_SESSION_TOKEN" > ./token.tmp && mv ./token.tmp ./token\nexec sleep 60\n', {mode: 0o755});
  const PATH = `${bin}:${process.env.PATH}`;
  const where = await scratchHome('codex-guard-', {PATH});
  const settings = path.join(where.scratch, 'launch-settings.json');
  fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [where.home], enabled_agents: enabled}));
  where.env.MESH_LAUNCH_SETTINGS = settings;
  const {child, result, output} = await runServer(where);
  assert.equal(result.listened, true, result.output);
  const host = spawn(hostCommand, hostArguments, {cwd: REPO, stdio: 'ignore',
    env: {PATH, HOME: where.home, XDG_RUNTIME_DIR: path.join(where.home, 'run'), LANG: 'C'}});
  await waitFor('ptyhost socket', 10000, () => fs.existsSync(path.join(where.home, 'run', 'session-mesh', 'ptyhost.sock')));
  const mesh = {output, base: `http://127.0.0.1:${where.port}`, home: where.home, scratch: where.scratch, server: child, host,
    token: () => fs.readFileSync(path.join(where.confDir, 'token'), 'utf8').trim()};
  running.push(mesh);
  return mesh;
}

const owner = (mesh: Running) => ({Authorization: `Bearer ${mesh.token()}`, Origin: mesh.base, 'Content-Type': 'application/json'});

async function create(mesh: Running, preset: string, name: string): Promise<Response> {
  const cwd = path.join(mesh.home, name);
  fs.mkdirSync(cwd, {recursive: true});
  return await fetch(`${mesh.base}/api/new`, {method: 'POST', headers: owner(mesh), body: JSON.stringify({preset, cwd, name})});
}

/** Start an agent session and return its session token once the fake Codex wrote it. */
async function agentToken(mesh: Running, preset: string, name: string): Promise<string> {
  const response = await create(mesh, preset, name);
  assert.equal(response.status, 200, await response.text());
  const file = path.join(mesh.home, name, 'token');
  await waitFor(`fake codex ${name}`, 15000, () => fs.existsSync(file));
  return fs.readFileSync(file, 'utf8').trim();
}

async function knownAgent(mesh: Running, name: string): Promise<string | null> {
  const data = await (await fetch(`${mesh.base}/api/sessions`, {headers: owner(mesh)})).json() as {mesh: {id: string; known_agent: string | null}[]};
  return data.mesh.find(item => item.id === name)?.known_agent ?? null;
}

async function requestCreate(mesh: Running, token: string, preset: unknown, fields: object = {}): Promise<{status: number; text: string}> {
  const response = await fetch(`${mesh.base}/api/session-actions/@self/request`, {method: 'POST',
    headers: {Authorization: `MeshSession ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'create', preset, ...fields})});
  return {status: response.status, text: await response.text()};
}

describe('launch settings enable codex and codex-yolo separately', () => {
  test('["codex"]: codex-yolo is refused to the owner and to agents', async () => {
    const mesh = await meshWith(['codex']);
    const refused = await create(mesh, 'codex-yolo', 'refused');
    assert.equal(refused.status, 400, await refused.clone().text());
    const token = await agentToken(mesh, 'codex', 'requester');
    assert.equal(await knownAgent(mesh, 'requester'), 'codex');
    const yolo = await requestCreate(mesh, token, 'codex-yolo');
    assert.equal(yolo.status, 400, `${yolo.text}\n${mesh.output().slice(-3000)}`);
    assert.match(yolo.text, /Unknown or disabled agent preset/);
    const grant = await fetch(`${mesh.base}/api/session-actions/@self/request`, {method: 'POST',
      headers: {Authorization: `MeshSession ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'allow_yolo'})});
    assert.equal(grant.status, 400, await grant.text());
    // A preset that is not a string is a bad request, not a server error.
    for (const odd of [['codex-yolo'], {codex: true}, 7]) {
      const malformed = await requestCreate(mesh, token, odd);
      assert.equal(malformed.status, 400, `${JSON.stringify(odd)}: ${malformed.text}`);
      assert.match(malformed.text, /Unknown or disabled agent preset/);
    }
    assert.equal((await requestCreate(mesh, token, 'codex')).status, 202);
  });

  test('["codex-yolo"]: codex is refused; the requester needs dedicated YOLO consent', async () => {
    const mesh = await meshWith(['codex-yolo']);
    const refused = await create(mesh, 'codex', 'refused');
    assert.equal(refused.status, 400, await refused.clone().text());
    const token = await agentToken(mesh, 'codex-yolo', 'unconfined');
    assert.equal(await knownAgent(mesh, 'unconfined'), 'codex');
    const plain = await requestCreate(mesh, token, 'codex');
    assert.equal(plain.status, 400);
    assert.match(plain.text, /Unknown or disabled agent preset/);
    const yolo = await requestCreate(mesh, token, 'codex-yolo');
    assert.equal(yolo.status, 202, `${yolo.text}\n${mesh.output().slice(-3000)}`);
    const request = JSON.parse(yolo.text).request;
    assert.equal(request.state, 'pending');
    const login = await fetch(`${mesh.base}/login`, {method: 'POST', redirect: 'manual',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({token: mesh.token()})});
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const headers = {Cookie: cookie, Origin: mesh.base, 'Content-Type': 'application/json'};
    const claim = async (id: string) => {
      const response = await fetch(`${mesh.base}/api/session-actions/${id}/claim`, {method: 'POST', headers,
        body: JSON.stringify({tab_nonce: 'a'.repeat(32)})});
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).claim_nonce;
    };
    const decision = (id: string, fields: object) => fetch(`${mesh.base}/api/session-actions/${id}/decision`, {
      method: 'POST', headers, body: JSON.stringify(fields)});
    const nonce = await claim(request.id);
    assert.equal((await decision(request.id, {approve: true, claim_nonce: nonce})).status, 400);
    const config = await (await fetch(`${mesh.base}/api/config`, {headers})).json();
    const once = await decision(request.id, {approve: true, claim_nonce: nonce, reviewed_yolo: true,
      options_revision: config.launch.agent_options_revision});
    assert.equal(once.status, 200, await once.clone().text());
    assert.equal((await once.json()).request.state, 'completed');
    const next = await requestCreate(mesh, token, 'codex-yolo');
    assert.equal(JSON.parse(next.text).request.state, 'pending', 'single consent does not delegate');
    const nextId = JSON.parse(next.text).request.id;
    assert.equal((await decision(nextId, {approve: false, claim_nonce: await claim(nextId)})).status, 200);
    const grant = await fetch(`${mesh.base}/api/session-actions/@self/request`, {method: 'POST',
      headers: {Authorization: `MeshSession ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'allow_yolo'})});
    assert.equal(grant.status, 202, await grant.clone().text());
    const id = (await grant.json()).request.id;
    const grantNonce = await claim(id);
    assert.equal((await decision(id, {approve: true, claim_nonce: grantNonce})).status, 400);
    const allowed = await decision(id, {approve: true, claim_nonce: grantNonce, reviewed_yolo: true});
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.equal((await allowed.json()).request.state, 'completed');

    const folder = await fetch(`${mesh.base}/api/organize`, {method: 'POST', headers,
      body: JSON.stringify({op: 'folder-add', name: 'Planning'})});
    assert.equal(folder.status, 200, await folder.text());
    const placed = await requestCreate(mesh, token, 'codex-yolo', {folder: 'Planning', identifier: 'placed-child'});
    assert.equal(placed.status, 202, placed.text);
    const placement = JSON.parse(placed.text).request;
    assert.equal(placement.state, 'pending', 'launch delegation does not authorize folder placement');
    const review = {approve: true, claim_nonce: await claim(placement.id), reviewed_details: true,
      options_revision: config.launch.agent_options_revision};
    assert.equal((await decision(placement.id, {...review, reviewed_folder: 'Planning'})).status, 400);
    assert.equal((await decision(placement.id, {...review, reviewed_yolo: true})).status, 400);
    const combined = await decision(placement.id, {...review, reviewed_yolo: true, reviewed_folder: 'Planning'});
    assert.equal(combined.status, 200, await combined.clone().text());
    assert.equal((await combined.json()).request.result.folder, 'Planning');

    const childDirectory = path.join(mesh.home, 'delegated-child');
    fs.mkdirSync(childDirectory);
    const automatic = await requestCreate(mesh, token, 'codex-yolo', {cwd: childDirectory, identifier: 'delegated-child'});
    assert.equal(automatic.status, 202, automatic.text);
    const accepted = JSON.parse(automatic.text).request;
    assert.equal(accepted.state, 'approved');
    await waitFor('delegated YOLO launch completion', 15000, async () => {
      const current = await fetch(`${mesh.base}/api/session-actions/@self/request?id=${accepted.id}`,
        {headers: {Authorization: `MeshSession ${token}`}});
      const {request} = await current.json();
      assert.notEqual(request.state, 'failed', JSON.stringify(request));
      return request.state === 'completed' && request.result.id === 'delegated-child';
    });
    const childTokenFile = path.join(childDirectory, 'token');
    await waitFor('delegated YOLO child token', 15000, () => fs.existsSync(childTokenFile));
    const childToken = fs.readFileSync(childTokenFile, 'utf8').trim();
    assert.ok(fs.readFileSync(path.join(childDirectory, 'launch-arguments'), 'utf8').split('\n').includes('--yolo'));
    assert.equal(JSON.parse((await requestCreate(mesh, childToken, 'codex-yolo')).text).request.state, 'pending');
    const second = await agentToken(mesh, 'codex-yolo', 'other');
    const isolated = await requestCreate(mesh, second, 'codex-yolo');
    assert.equal(JSON.parse(isolated.text).request.state, 'pending');
  });
});

describe('owner confirmation dialog', () => {
  test('names a preset by its form label', async () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(REPO, 'static', 'i18n', 'en.json'), 'utf8')) as Record<string, string>;
    setTranslator((key, params = {}) => (catalog[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(params[name])));
    const shown: string[] = [];
    const consents: Array<boolean | undefined> = [];
    const gate = createSessionRequestGate({
      claim: async () => ({kind: 'claimed', claimNonce: 'n'.repeat(32)}),
      canAsk: () => true,
      choose: async ask => { shown.push(ask.description); return 'yes'; },
      decide: async (_id, _approve, _nonce, _revision, _details, _title, _folder, reviewedYolo) => {
        consents.push(reviewedYolo);
        return 'settled';
      },
      notify: () => {},
    });
    await gate.consider([
      {id: 'yolo', action: 'create', state: 'pending', preset: 'codex-yolo', model: null, source: {id: 'agent'}},
      {id: 'plain', action: 'create', state: 'pending', preset: 'codex', model: null, source: {id: 'agent'}},
      {id: 'grant', action: 'allow_yolo', state: 'pending', preset: 'codex', model: null, source: {id: 'agent'}},
    ]);
    assert.match(shown[0], /Codex YOLO session.*without command approvals or sandboxing/);
    assert.doesNotMatch(shown[0], /codex-yolo/);
    assert.match(shown[1], /new codex session/);
    assert.match(shown[2], /unlimited Codex YOLO sessions without asking again/);
    assert.deepEqual(consents, [true, false, true]);
  });
});
