// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {withLab} from './restore-exact-lib.ts';
import {attach, request, waitFor} from './ptyhost-wire-lib.ts';
import {nativeProbe} from './native-probe.ts';

const TIMEOUT = {timeout: 120000};

test('Claude recovery is explicit, per incarnation and scoped to the saved account', TIMEOUT, async () => {
  await withLab(async lab => {
    const socket = path.join(lab.mesh.home, 'run/session-mesh/ptyhost.sock');
    const headers = {Authorization: `Bearer ${lab.mesh.token()}`, Origin: lab.mesh.base,
      'Content-Type': 'application/json'};
    const cwd = lab.offers.alpha.cwd;
    const launch = async (name: string, options = "") => {
      const r = await fetch(`${lab.mesh.base}/api/new`, {method: 'POST', headers,
        body: JSON.stringify({preset: 'claude', account: 'orchard', cwd, name, options})});
      assert.equal(r.status, 200, await r.text());
    };
    await launch('untouched');
    await launch('typed');
    await launch('initial', '--plugin-dir /example/plugin "A fictional initial prompt"');
    await launch('uncertain');
    await launch('native-wake');
    await launch('hooked');
    await launch('observed');
    await waitFor('recording agents started', 30000, () => lab.starts() === 7);
    const listed = await request(socket, {op: 'list'}) as any[];
    const dir = path.dirname(socket);
    const journal = (name: string) => {
      const row = listed.find(row => row.name === name);
      assert.match(row.first_interaction_nonce, /^[a-f0-9]{32}$/);
      return path.join(dir, `first-interaction-${row.first_interaction_nonce}`);
    };
    const state = (name: string) => {
      try { return JSON.parse(fs.readFileSync(journal(name), 'utf8')).state; }
      catch { return 'unknown'; }
    };
    assert.equal(state('untouched'), 'empty');
    assert.equal(state('typed'), 'empty');
    assert.notEqual(state('initial'), 'empty');

    const terminal = await attach(socket, 'typed');
    terminal.send('D', Buffer.from('\x1b[I'));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(state('typed'), 'empty', 'automatic focus report is not first interaction');
    terminal.send('D', Buffer.from('a fictional prompt\r'));
    await waitFor('typed prompt reached the PTY', 5000, () => state('typed') === 'interacted');
    terminal.close();

    const wake = listed.find(row => row.name === 'native-wake');
    assert.deepEqual(await request(socket, {op: 'record_interaction_if', name: wake.name, created: wake.created + 1}), {ok: false});
    assert.equal(state('native-wake'), 'empty');
    assert.deepEqual(await request(socket, {op: 'record_interaction_if', name: wake.name, created: wake.created}), {ok: true});
    assert.equal(state('native-wake'), 'unknown');
    await waitFor('hooked prompt recorded', 10000, () => state('hooked') === 'interacted');

    // A Claude transcript can be observed through the exact profile metadata,
    // without a corresponding terminal or hook receipt.
    const observed = listed.find(row => row.name === 'observed');
    let pid = 0;
    await waitFor('the observed Claude process', 10000, async () => {
      const row = (await lab.sessionsJson()).json.mesh.find(row => row.name === 'observed');
      pid = row?.agent?.pid;
      return Number.isInteger(pid) && pid > 0;
    });
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const root = path.join(lab.mesh.home, 'orchard');
    fs.mkdirSync(path.join(root, 'sessions'), {recursive: true});
    fs.writeFileSync(path.join(root, 'sessions', `${pid}.json`),
      JSON.stringify({pid, procStart, sessionId: observed.first_interaction_sid, status: 'idle'}));
    const project = path.join(root, 'projects', 'example');
    fs.mkdirSync(project, {recursive: true});
    const transcript = path.join(project, `${observed.first_interaction_sid}.jsonl`);
    fs.writeFileSync(transcript, JSON.stringify({type: 'user', cwd, sessionId: observed.first_interaction_sid,
      timestamp: new Date().toISOString(), message: {role: 'user', content: 'Fictional prompt'}}) + '\n');
    await waitFor('observed history recorded', 10000, async () => {
      await lab.sessionsJson();
      return state('observed') === 'interacted';
    });
    fs.unlinkSync(transcript);

    const snapshot = () => JSON.parse(fs.readFileSync(path.join(lab.mesh.confDir, 'sessions-snapshot.json'), 'utf8'));
    await waitFor('the exact Claude incarnations recorded', 30000, async () => {
      await lab.sessionsJson();
      return ['untouched', 'typed', 'initial', 'uncertain', 'native-wake', 'hooked', 'observed'].every(name =>
        snapshot().live.some((entry: any) => entry.name === name && entry.agent?.session_id && entry.first_interaction_nonce));
    });
    const before = snapshot().live.find((entry: any) => entry.name === 'untouched');
    const foreign = path.join(lab.mesh.home, 'garden', 'projects', 'example');
    fs.mkdirSync(foreign, {recursive: true});
    fs.writeFileSync(path.join(foreign, `${before.agent.session_id}.jsonl`), '{}\n');
    fs.writeFileSync(journal('uncertain'), '{', {mode: 0o600}); // interrupted journal write
    await lab.restartHost();
    await waitFor('recovery offers', 30000, async () => {
      await lab.sessionsJson();
      return lab.snapshotLost().some(row => row.name === 'untouched');
    });

    const names = ['untouched', 'typed', 'initial', 'uncertain', 'native-wake', 'hooked', 'observed'];
    const answer = await lab.post({names});
    assert.equal(answer.status, 200, answer.text);
    for (const name of names) {
      const r = answer.json.results[name];
      assert.equal(r.code, 'history-unavailable', JSON.stringify(r));
      assert.equal(r.ok, false);
    }
    const empty = answer.json.results.untouched;
    assert.equal(empty.first_interaction, 'empty');
    assert.equal(answer.json.results.typed.first_interaction, 'interacted');
    assert.equal(answer.json.results.uncertain.first_interaction, 'unknown');
    assert.equal(answer.json.results['native-wake'].first_interaction, 'unknown');
    assert.equal(answer.json.results.hooked.first_interaction, 'interacted');
    assert.equal(answer.json.results.observed.first_interaction, 'interacted');
    assert.notEqual(answer.json.results.initial.first_interaction, 'empty');
    assert.equal((await lab.listed()).length, 0, 'ordinary restore does not start an empty session');
    const body = {names: ['untouched'], expected: empty.expected, recovery: {...empty.recovery, mode: 'empty'}};
    assert.equal((await lab.post({...body, recovery: {...body.recovery, account: 'garden'}})).json.results.untouched.ok, false);
    assert.equal((await lab.post({...body, expected: {...body.expected, created: before.created + 1}})).json.results.untouched.ok, false);
    const unknown = answer.json.results.uncertain;
    assert.equal((await lab.post({names: ['uncertain'], expected: unknown.expected,
      recovery: {...unknown.recovery, mode: 'empty'}})).json.results.uncertain.ok, false);
    const recovered = await lab.post(body);
    assert.equal(recovered.json.results.untouched.ok, true, recovered.text);
    assert.equal(recovered.json.results.untouched.id, 'untouched');
    await waitFor('empty Claude relaunched', 20000, () => lab.starts() === 8);
    const newRow = (await request(socket, {op: 'list'}) as any[]).find(row => row.name === 'untouched');
    assert.equal(newRow.cwd, cwd);
    assert.equal(newRow.meta.account, 'orchard');
    assert.equal(newRow.meta.account_context_revision, before.account_context_revision);
    assert.equal(newRow.first_interaction_sid, before.agent.session_id);
    const argv = fs.readFileSync(lab.argvLog, 'utf8').split('--- start').at(-1)!;
    assert.ok(argv.includes(`--session-id\n${before.agent.session_id}\n`), argv);
    assert.ok(!argv.includes('--resume\n'), argv);
  }, {env: {EIO_BACKEND: 'posix', MESH_MESH_PLATFORM_CMD: nativeProbe('MESH_MESH_PLATFORM_CMD')}, claudeLines: [
    'if [ "$MESH_SESSION" = hooked ]; then',
    '  previous=; for opt in "$@"; do if [ "$previous" = --session-id ]; then sid="$opt"; break; fi; previous="$opt"; done',
    `  printf '{"hook_event_name":"UserPromptSubmit","prompt_id":"fiction","session_id":"%s"}' "$sid" | "${nativeProbe('MESH_EVENT_CMD')}" claude`,
    'fi', 'exec "$HOME/claude" 90'
  ], prepare: (home, confDir) => {
    fs.copyFileSync('/bin/sleep', path.join(home, 'claude'));
    fs.chmodSync(path.join(home, 'claude'), 0o700);
    fs.chmodSync(path.dirname(confDir), 0o700);
    for (const id of ['orchard', 'garden']) for (const suffix of ['', '-history'])
      fs.mkdirSync(path.join(home, id + suffix), {mode: 0o700});
    fs.writeFileSync(path.join(confDir, 'backend-profiles.json'), JSON.stringify({version: 1,
      profiles: ['orchard', 'garden'].map(id => ({
        backend: 'claude', id, label: id, enabled: true, roots: {config: path.join(home, id), history: path.join(home, id + '-history')},
      }))}), {mode: 0o600});
  }});
});
