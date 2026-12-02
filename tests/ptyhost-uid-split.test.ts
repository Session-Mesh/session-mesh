// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Exercise the real Linux UID split in a disposable user namespace. The --inside
// entry can also be run as root in a disposable container with three available UIDs.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {ptyhostArgv} from './ptyhost-command.ts';
import {attach, request, waitFor} from './ptyhost-wire-lib.ts';

const RUNNER_UID = 1001;
const AGENT_UID = 1000;
const WEB_UID = 1002;
const CANARY = 'runner-secret-canary';
const NAMESPACE = ['--map-auto', '--setuid', '0', '--setgid', '0'];
const CONNECT = `
const socket = require('node:net').createConnection(process.argv[1]);
socket.once('connect', () => socket.destroy());
socket.once('error', () => { process.exitCode = 1; });
`;

function identity(uid: number, groups = '--clear-groups'): string[] {
  return [`--reuid=${uid}`, `--regid=${uid}`, groups];
}

function runAs(uid: number, argv: string[], groups?: string) {
  const command = spawnSync('/usr/bin/setpriv', [...identity(uid, groups), ...argv], {encoding: 'utf8', timeout: 3000});
  if (command.error) throw command.error;
  assert.notEqual(command.status, null, command.stderr);
  return command;
}

function mkdirOwned(dir: string, uid: number, mode: number): void {
  fs.mkdirSync(dir, {mode});
  fs.chownSync(dir, uid, uid);
  fs.chmodSync(dir, mode);
}

function agentHome(): string {
  const row = spawnSync('getent', ['passwd', String(AGENT_UID)], {encoding: 'utf8', timeout: 3000});
  assert.equal(row.status, 0, row.stderr);
  const home = row.stdout.trim().split(':')[5];
  assert.ok(home, 'the isolated agent UID needs a passwd entry');
  return home;
}

function procStatus(pid: number, name: string): string {
  const row = fs.readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').find(line => line.startsWith(`${name}:`));
  assert.ok(row, `missing ${name} in the process status`);
  return row.slice(name.length + 1).trim();
}

async function withHost(native: string, base: string, name: string, options: {uidDrop: boolean; args?: string[]},
  body: (socket: string, pid: number) => Promise<void>): Promise<void> {
  const runtime = path.join(base, name);
  mkdirOwned(runtime, RUNNER_UID, 0o710);
  const socket = path.join(runtime, 'session-mesh/ptyhost.sock');
  const capabilities = options.uidDrop ? ['--ambient-caps=+setuid,+setgid,+setpcap', '--inh-caps=+setuid,+setgid,+setpcap'] : [];
  const argv = [...identity(RUNNER_UID), ...capabilities, '--no-new-privs', native, ...(options.args ?? [])];
  const host = spawn('/usr/bin/setpriv', argv, {cwd: '/', detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: '/usr/bin:/bin', HOME: runtime, SHELL: '/bin/sh', XDG_RUNTIME_DIR: runtime,
    MESH_PTY_AGENT_UID: String(AGENT_UID), MESH_PARENT_ONLY: CANARY,
  }});
  let ended = false;
  let failure: Error | undefined;
  let stderr = '';
  host.stderr.on('data', chunk => { stderr += String(chunk); });
  host.on('error', error => { failure = error; });
  const closed = new Promise<void>(resolve => host.once('close', () => { ended = true; resolve(); }));
  try {
    await waitFor('isolated PTY host accepts connections', 5000, async () => {
      assert.equal(ended, false, stderr);
      if (failure) throw failure;
      return request(socket, {op: 'list'}).then(() => true, () => false);
    });
    assert.ok(host.pid);
    await body(socket, host.pid);
  } finally {
    if (!ended && !failure) host.kill('SIGTERM');
    try { await waitFor('isolated PTY host exits', 7000, () => ended); }
    catch (error) { host.kill('SIGKILL'); await closed; throw error; }
  }
}

async function uidSplit(native: string, node: string, base: string): Promise<void> {
  const cwd = path.join(base, 'agent-cwd');
  mkdirOwned(cwd, AGENT_UID, 0o700);
  const sharedCwd = path.join(base, 'reachable-cwd');
  fs.mkdirSync(sharedCwd);
  fs.chmodSync(sharedCwd, 0o755);
  const secret = path.join(base, 'runner-secret');
  fs.writeFileSync(secret, CANARY, {mode: 0o600});
  fs.chownSync(secret, RUNNER_UID, RUNNER_UID);
  const home = agentHome();

  // Restart with a fresh runtime directory before running without the UID-drop capabilities.
  for (const [attempt, uidDrop] of [[1, true], [2, true], [3, false]] as const) {
    await withHost(native, base, `runtime-${attempt}`, {uidDrop}, async (socket, pid) => {
      const shellCwd = uidDrop ? cwd : sharedCwd;
      assert.equal(procStatus(pid, 'Uid').split(/\s+/)[0], String(RUNNER_UID));
      assert.equal(fs.statSync(socket).mode & 0o777, 0o660);
      const web = runAs(WEB_UID, [node, '-e', CONNECT, socket], `--groups=${RUNNER_UID}`);
      assert.equal(web.status, 0, web.stderr);
      assert.deepEqual(await request(socket, {op: 'new', name: 'rejected-env', cwd, env: {LD_PRELOAD: '/nonexistent/fixture.so'}}),
        {error: 'invalid env'});

      const marker = path.join(uidDrop ? cwd : base, `started-${attempt}`);
      // The failure case must detect a fallback even if the command wrongly
      // starts under the runner UID rather than the isolated agent UID.
      if (!uidDrop) {
        fs.writeFileSync(marker, '');
        fs.chmodSync(marker, 0o666);
        for (const uid of [RUNNER_UID, AGENT_UID]) {
          assert.equal(runAs(uid, ['/usr/bin/test', '-x', shellCwd]).status, 0);
          assert.equal(runAs(uid, ['/usr/bin/test', '-w', marker]).status, 0);
        }
      }
      const command = `printf 'started\\n' > '${marker}'; printf 'MESH_UID_SPLIT_READY\\n'; `
        + `if /usr/bin/setpriv --reuid=${RUNNER_UID} --regid=${RUNNER_UID} --clear-groups true >/dev/null 2>&1; `
        + 'then echo REGAINED; else echo REGAIN_REFUSED; fi; sleep 20';
      assert.deepEqual(await request(socket, {op: 'new', name: 'isolated', cwd: shellCwd, command}), {ok: true, name: 'isolated'});
      const list = async () => await request(socket, {op: 'list'}) as {name: string; pid: number}[];
      if (!uidDrop) {
        await waitFor('the failed launch ends', 5000, async () => !(await list()).some(row => row.name === 'isolated'));
        assert.equal(fs.readFileSync(marker, 'utf8'), '', 'a failed UID drop must not run the shell');
        return;
      }

      await waitFor('the shell executed as the agent', 12000, () => fs.existsSync(marker));
      const attached = await attach(socket, 'isolated');
      try {
        await waitFor('PTY replay reports the refused UID change', 5000, () => {
          const output = attached.output();
          return output.includes('MESH_UID_SPLIT_READY') && output.includes('REGAIN_REFUSED');
        });
        assert.doesNotMatch(attached.output(), /REGAINED\r|runner-secret-canary/);
      } finally { attached.close(); }

      const sessions = await list();
      const session = sessions.find(row => row.name === 'isolated');
      assert.ok(session);
      for (const field of ['Uid', 'Gid']) {
        assert.deepEqual(procStatus(session.pid, field).split(/\s+/), Array(4).fill(String(AGENT_UID)));
      }
      assert.equal(procStatus(session.pid, 'Groups'), '');
      assert.equal(procStatus(session.pid, 'CapEff'), '0000000000000000');
      assert.equal(procStatus(session.pid, 'CapBnd'), '0000000000000000');
      assert.equal(procStatus(session.pid, 'NoNewPrivs'), '1');
      const env = fs.readFileSync(`/proc/${session.pid}/environ`, 'utf8').split('\0');
      assert.ok(env.includes(`HOME=${home}`));
      assert.equal(env.some(item => item.startsWith('LD_') || item.startsWith('MESH_PARENT_ONLY=')), false);
      const fdDir = `/proc/${session.pid}/fd`;
      assert.equal(fs.readdirSync(fdDir).some(name => fs.readlinkSync(path.join(fdDir, name)).includes('runner-secret')), false);
      assert.notEqual(runAs(AGENT_UID, ['/usr/bin/test', '-r', secret]).status, 0);
      assert.notEqual(runAs(AGENT_UID, [node, '-e', CONNECT, socket]).status, 0);
    });
  }
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

async function uidPresets(native: string, base: string): Promise<void> {
  const cwd = path.join(base, 'agent-cwd');
  mkdirOwned(cwd, AGENT_UID, 0o700);
  const bin = path.join(base, 'launchers');
  fs.mkdirSync(bin, {mode: 0o755});
  fs.chmodSync(bin, 0o755);
  const source = JSON.stringify({version: 1, runner_id: 'local', resource_id: 'agent', incarnation: '1'.repeat(32), correlation_id: '2'.repeat(32)});
  const receipt = `${'3'.repeat(64)}:${'4'.repeat(16)}`;
  const launchers: Record<string, {executable: {path: string; sha256: string}; entrypoint: []; environment: []}> = {};
  const presets = [];
  const cases = [];
  const script = '#!/bin/sh\nprintf \'%s\\n\' "$*" > ./resume-args\n'
    + 'printf \'%s\\n\' "$(id -u):$HOME" > ./resume-identity\nsleep 10\n';
  for (const [kind, prefix, suffix] of [['claude', '--resume', '1'], ['codex', 'resume', '2']]) {
    const executable = path.join(bin, kind);
    fs.writeFileSync(executable, script, {mode: 0o755});
    fs.chmodSync(executable, 0o755);
    const conversationId = `aaaaaaaa-bbbb-cccc-dddd-${'e'.repeat(11)}${suffix}`;
    const args = [prefix, conversationId];
    const profile = {arguments: args, conversationId, kind, version: 1};
    const fingerprint = sha(JSON.stringify(profile));
    launchers[kind] = {executable: {path: executable, sha256: sha(script)}, entrypoint: [], environment: []};
    presets.push({source, receipt, cwd, profile: {...profile, fingerprint}});
    const preset = `resume-${sha(JSON.stringify({cwd, profile: fingerprint, receipt, source}))}`;
    cases.push({kind, preset, expected: `${args.join(' ')}\n`});
  }
  const privateDir = path.join(base, 'sealed');
  mkdirOwned(privateDir, RUNNER_UID, 0o700);
  const config = path.join(privateDir, 'presets.json');
  const content = JSON.stringify({version: 1, launchers, presets});
  fs.writeFileSync(config, content, {mode: 0o600});
  fs.chownSync(config, RUNNER_UID, RUNNER_UID);
  const claude = cases[0]!;
  const codex = cases[1]!;
  const home = agentHome();

  await withHost(native, base, 'runtime-presets', {uidDrop: true, args: ['--agent-preset-config', config, sha(content)]}, async socket => {
    const ready = (preset: string) => request(socket, {op: 'preset_ready', preset});
    for (const {kind, preset, expected} of cases) {
      assert.deepEqual(await ready(preset), {version: 1, ready: true});
      const result = await request(socket, {op: 'new_preset_bound', name: kind, preset, deadline_ns: (process.hrtime.bigint() + 5_000_000_000n).toString()});
      assert.equal((result as {ok?: boolean}).ok, true, JSON.stringify(result));
      const args = path.join(cwd, 'resume-args');
      const who = path.join(cwd, 'resume-identity');
      await waitFor(`${kind} resumed with the exact arguments and agent identity`, 3000, () =>
        fs.existsSync(args) && fs.existsSync(who) && fs.readFileSync(args, 'utf8') === expected
          && fs.readFileSync(who, 'utf8') === `${AGENT_UID}:${home}\n`);
      fs.unlinkSync(args);
      fs.unlinkSync(who);
    }
    fs.chownSync(cwd, RUNNER_UID, RUNNER_UID);
    assert.ok('error' in (await ready(claude.preset) as object), 'a different directory owner is refused');
    fs.chownSync(cwd, AGENT_UID, AGENT_UID);
    const moved = `${cwd}-moved`;
    fs.renameSync(cwd, moved);
    fs.symlinkSync(moved, cwd);
    assert.ok('error' in (await ready(codex.preset) as object), 'a symlink in place of the directory is refused');
    fs.unlinkSync(cwd);
    fs.renameSync(moved, cwd);
    fs.writeFileSync(launchers.claude!.executable.path, '#!/bin/sh\nexit 0\n');
    assert.ok('error' in (await ready(claude.preset) as object), 'a changed executable is refused');
  });
}

type Scenario = 'uid' | 'presets';

function runInNamespace(t: TestContext, scenario: Scenario): void {
  if (process.platform !== 'linux' || !fs.existsSync('/usr/bin/setpriv')) {
    t.skip('requires Linux and setpriv');
    return;
  }
  const probe = spawnSync('unshare', [...NAMESPACE, '/usr/bin/true'], {encoding: 'utf8', timeout: 3000});
  if (probe.status !== 0) {
    t.skip(`subordinate UID namespace unavailable: ${probe.error?.message ?? probe.stderr.trim()}`);
    return;
  }
  const stage = fs.mkdtempSync('/tmp/mesh-uid-stage-');
  try {
    fs.chmodSync(stage, 0o755);
    for (const name of [path.basename(import.meta.filename), 'ptyhost-command.ts', 'ptyhost-wire-lib.ts']) {
      fs.copyFileSync(path.join(import.meta.dirname, name), path.join(stage, name));
      fs.chmodSync(path.join(stage, name), 0o644);
    }
    const [host] = ptyhostArgv();
    const native = path.join(stage, 'mesh-ptyhost');
    const node = path.join(stage, 'node');
    fs.copyFileSync(host!, native, fs.constants.COPYFILE_FICLONE);
    fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
    for (const executable of [native, node]) fs.chmodSync(executable, 0o755);
    const entry = path.join(stage, path.basename(import.meta.filename));
    const result = spawnSync('unshare', [...NAMESPACE, node, '--experimental-strip-types', entry, '--inside', scenario, native, node],
      {encoding: 'utf8', timeout: 90000});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { fs.rmSync(stage, {recursive: true, force: true}); }
}

if (process.argv[2] === '--inside') {
  assert.equal(process.platform, 'linux');
  assert.equal(process.getuid?.(), 0, 'use an isolated Linux root');
  const [scenario, native, node] = process.argv.slice(3);
  assert.ok(native && path.isAbsolute(native));
  const base = fs.mkdtempSync('/tmp/mesh-uid-split-');
  try {
    fs.chmodSync(base, 0o711);
    if (scenario === 'presets') await uidPresets(native, base);
    else {
      assert.equal(scenario, 'uid');
      assert.ok(node && path.isAbsolute(node));
      await uidSplit(native, node, base);
    }
  } finally { fs.rmSync(base, {recursive: true, force: true}); }
} else {
  test('native PTY host drops the agent UID and refuses a failed drop', {timeout: 95000}, t => runInNamespace(t, 'uid'));
  test('native presets resume after the UID drop and recheck paths and ownership', {timeout: 95000}, t => runInNamespace(t, 'presets'));
}
