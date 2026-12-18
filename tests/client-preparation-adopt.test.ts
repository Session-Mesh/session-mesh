// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// POST /api/adopt preparation wiring. The front and PTY host are native; Pi and Vibe are CLI doubles,
// confined to this test's HOME. Pi writes the transcript shape the native discoverer reads.
import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, scratchHome} from './mesh-server-lib.ts';
import {request as hostRequest, waitFor} from './ptyhost-wire-lib.ts';
import {http, Side} from './web-front-sides-lib.ts';

class Outside {
  readonly child: ChildProcess;
  private pidFile = '';
  constructor(command: string, cwd: string, home: string, env: Record<string, string>) {
    this.child = spawn('script', ['-qfec', command, '/dev/null'], {cwd, stdio: 'ignore', detached: true,
      env: {PATH: process.env.PATH, HOME: home, SHELL: '/bin/bash', LANG: 'C', ...env}});
  }
  async started(pidFile: string): Promise<number> {
    this.pidFile = pidFile;
    let pid = 0;
    await waitFor('owned CLI process started', 10000, async () => {
      try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { /* not started */ }
      return Number.isSafeInteger(pid) && pid > 0;
    });
    return pid;
  }
  kill(): void { try { process.kill(-this.child.pid!, 'SIGKILL'); } catch { /* gone */ } }
  async stop(ownedPid: number): Promise<void> {
    // `script` may put the command in a different process group. Its PID file names the exact
    // CLI process we started; kill that process group as well as the launcher group.
    try {
      const environ = fs.readFileSync(`/proc/${ownedPid}/environ`, 'utf8').split('\0');
      if (!environ.includes(`MESH_FAKE_PID_FILE=${this.pidFile}`)) throw new Error('not the owned fake CLI');
      const stat = fs.readFileSync(`/proc/${ownedPid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const group = Number(fields[2]);
      if (Number.isSafeInteger(group) && group > 0) process.kill(-group, 'SIGKILL');
    } catch { /* gone */ }
    try {
      const environ = fs.readFileSync(`/proc/${ownedPid}/environ`, 'utf8').split('\0');
      if (environ.includes(`MESH_FAKE_PID_FILE=${this.pidFile}`)) process.kill(ownedPid, 'SIGKILL');
    } catch { /* gone or not our fixture process */ }
    this.kill();
    if (this.child.exitCode === null && this.child.signalCode === null)
      await new Promise<void>(resolve => this.child.once('close', () => resolve()));
    await waitFor(`owned process ${ownedPid} exited`, 10000, () => {
      try {
        const stat = fs.readFileSync(`/proc/${ownedPid}/stat`, 'utf8');
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] === 'Z';
      } catch { return true; }
    });
  }
}

function cli(bin: string, name: string, body: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, {mode: 0o755});
}

function writePiTranscript(agentHome: string, cwd: string, id: string): void {
  const file = path.join(agentHome, 'sessions', '2026-12', `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({type: 'session', version: 3, id, cwd}) + '\n');
}

test('adoption consumes one Pi preparation ticket and carries Vibe hook metadata', {
  timeout: 180_000, skip: process.platform !== 'linux' && 'script -qfec external-process discovery is Linux-only',
}, async () => {
  const piId = crypto.randomUUID(), vibeId = crypto.randomUUID(), refuseId = crypto.randomUUID();
  const scratch = await scratchHome('adopt-client-prep-', {MESH_TEST_TERMINAL_PARENT: String(process.pid)});
  const side = new Side('front', scratch);
  const terminals: Outside[] = [];
  const ownedExternalPids: number[] = [];
  const adoptedNames: string[] = [];
  let failure: unknown;
  try {
    const bin = path.join(scratch.home, '.local', 'bin');
    const meshBin = path.join(scratch.scratch, 'mesh-bin');
    const work = path.join(scratch.home, 'work');
    const externalHome = path.join(scratch.scratch, 'external-home');
    fs.mkdirSync(bin, {recursive: true}); fs.mkdirSync(meshBin); fs.mkdirSync(work); fs.mkdirSync(externalHome);
    fs.mkdirSync(path.join(scratch.home, '.pi', 'agent'), {recursive: true});
    const piVersion = path.join(scratch.scratch, 'pi-version');
    const piCapture = path.join(scratch.scratch, 'pi-capture');
    fs.writeFileSync(piVersion, '1.3.0');
    cli(bin, 'pi', `if [ "$1" = --version ]; then cat '${piVersion}'; exit 0; fi
printf '%s\\n' "$$" > "$MESH_FAKE_PID_FILE"
if [ -n "$MESH_SESSION" ]; then printf 'MESH_SESSION=%s\\nPI_CODING_AGENT_DIR=%s\\n' "$MESH_SESSION" "$PI_CODING_AGENT_DIR" > '${piCapture}'; fi
exec -a pi bash -c 'while :; do sleep 1; done'`);
    cli(bin, 'vibe', `
printf '%s\\n' "$$" > "$MESH_FAKE_PID_FILE"
exec -a vibe bash -c 'while :; do sleep 1; done' vibe "$@"`);
    cli(meshBin, 'mesh-board-mcp', 'exit 0');
    cli(meshBin, 'mesh-event', 'exit 0');
    fs.writeFileSync(path.join(scratch.home, '.profile'), 'export PATH="$HOME/.local/bin:$PATH"\n');
    scratch.env.PATH = `${bin}:${process.env.PATH}`;
    scratch.env.MESH_BIN_DIR = meshBin;
    const settings = path.join(scratch.scratch, 'launch-settings.json');
    fs.writeFileSync(settings, JSON.stringify({v: 1, workspace_roots: [scratch.home],
      enabled_agents: ['pi', 'vibe']}));
    scratch.env.MESH_LAUNCH_SETTINGS = settings;
    await side.startHost();
    side.writeToken();
    await side.startServer();

    const piCwd = path.join(work, 'pi'); fs.mkdirSync(piCwd);
    writePiTranscript(path.join(scratch.home, '.pi', 'agent'), piCwd, piId);
    const piPidFile = path.join(scratch.scratch, 'pi-pid');
    const pi = new Outside(`'${path.join(bin, 'pi')}'`, piCwd, externalHome,
      {MESH_FAKE_PID_FILE: piPidFile});
    terminals.push(pi); const piPid = await pi.started(piPidFile);
    ownedExternalPids.push(piPid);
    let discoveredPiPid = 0;
    await waitFor('Pi transcript is discovered', 20000, async () => {
      const {external} = JSON.parse((await side.send(http('GET', '/api/sessions', side.token))).body) as
        {external: {pid: number; agent?: {session_id?: string}}[]};
      discoveredPiPid = external.find(row => row.pid === piPid && row.agent?.session_id === piId)?.pid ?? 0;
      return discoveredPiPid !== 0;
    });
    const piReply = await side.send(http('POST', '/api/adopt', side.token, JSON.stringify({pid: discoveredPiPid, mode: 'resume'})));
    assert.equal(piReply.status, 200, piReply.body);
    const {id: piName} = JSON.parse(piReply.body) as {id: string};
    adoptedNames.push(piName);
    const piEnvFile = piCapture;
    await waitFor('adopted Pi records its environment', 15000, () => fs.existsSync(piEnvFile));
    const piEnv = new Map(fs.readFileSync(piEnvFile, 'utf8').trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    const overlay = piEnv.get('PI_CODING_AGENT_DIR')!;
    assert.ok(overlay.startsWith(path.join(scratch.confDir, 'pi-agent-overlays') + path.sep), overlay);
    assert.deepEqual(fs.readdirSync(path.dirname(overlay)), [path.basename(overlay)], 'Pi preparation created one overlay');
    assert.equal(piEnv.get('MESH_SESSION'), piName, 'the adopted process receives the prepared launch environment');

    const vibeCwd = path.join(work, 'vibe'); fs.mkdirSync(vibeCwd);
    const vibePidFile = path.join(scratch.scratch, 'vibe-pid');
    const vibe = new Outside(`'${path.join(bin, 'vibe')}' --resume ${vibeId}`, vibeCwd, externalHome,
      {MESH_FAKE_PID_FILE: vibePidFile});
    terminals.push(vibe); const vibePid = await vibe.started(vibePidFile);
    ownedExternalPids.push(vibePid);
    let discoveredVibePid = 0;
    await waitFor('Vibe is listed outside the mesh', 20000, async () => {
      const {external} = JSON.parse((await side.send(http('GET', '/api/sessions', side.token))).body) as
        {external: {pid: number; agent?: {session_id?: string}}[]};
      discoveredVibePid = external.find(row => row.pid === vibePid && row.agent?.session_id === vibeId)?.pid ?? 0;
      return discoveredVibePid !== 0;
    });
    const vibeReply = await side.send(http('POST', '/api/adopt', side.token, JSON.stringify({pid: discoveredVibePid, mode: 'resume'})));
    assert.equal(vibeReply.status, 200, vibeReply.body);
    const {id: vibeName} = JSON.parse(vibeReply.body) as {id: string};
    adoptedNames.push(vibeName);
    const hostRows = await hostRequest(side.socket, {op: 'list'}) as {name: string; meta: Record<string, unknown>}[];
    const hooksId = hostRows.find(row => row.name === vibeName)?.meta.vibe_hooks;
    assert.equal(typeof hooksId, 'string', 'the prepared Vibe hook ID is in the new session metadata');
    assert.deepEqual(fs.readdirSync(path.join(scratch.confDir, 'mesh-vibe-hooks')), [hooksId], 'one hook resource was prepared');

    // A runtime preparation refusal must happen before stopping the external Pi process.
    const refuseCwd = path.join(work, 'refuse'); fs.mkdirSync(refuseCwd);
    writePiTranscript(path.join(scratch.home, '.pi', 'agent'), refuseCwd, refuseId);
    const refusedPidFile = path.join(scratch.scratch, 'refused-pid');
    const refused = new Outside(`'${path.join(bin, 'pi')}'`, refuseCwd, externalHome,
      {MESH_FAKE_PID_FILE: refusedPidFile});
    terminals.push(refused); const refusedPid = await refused.started(refusedPidFile);
    ownedExternalPids.push(refusedPid);
    fs.writeFileSync(piVersion, '1.2.9');
    let discoveredRefusedPid = 0;
    await waitFor('second Pi transcript is discovered', 20000, async () => {
      const {external} = JSON.parse((await side.send(http('GET', '/api/sessions', side.token))).body) as
        {external: {pid: number; agent?: {session_id?: string}}[]};
      discoveredRefusedPid = external.find(row => row.pid === refusedPid && row.agent?.session_id === refuseId)?.pid ?? 0;
      return discoveredRefusedPid !== 0;
    });
    const refusal = await side.send(http('POST', '/api/adopt', side.token, JSON.stringify({pid: discoveredRefusedPid, mode: 'resume'})));
    assert.equal(refusal.status, 503, refusal.body);
    assert.match(refusal.body, /Pi 1\.2\.9/);
    assert.equal(process.kill(discoveredRefusedPid, 0), true, 'preparation refusal preserves the external terminal');
  } catch (error) {
    failure = error;
  } finally {
    const cleanupErrors: unknown[] = [];
    // Retire each adopted session through its exact PTY-host name before stopping the host.
    for (const name of adoptedNames) {
      try { await hostRequest(side.socket, {op: 'kill', name}); }
      catch (error) { cleanupErrors.push(error); }
    }
    if (adoptedNames.length > 0) {
      try {
        await waitFor('owned adopted PTY sessions exited', 15000, async () => {
          const names = new Set((await side.listed()).keys());
          return adoptedNames.every(name => !names.has(name));
        });
      } catch (error) { cleanupErrors.push(error); }
    }
    for (let i = 0; i < terminals.length; i += 1) {
      try {
        const pid = ownedExternalPids[i];
        if (pid !== undefined) await terminals[i]!.stop(pid);
        else terminals[i]!.kill();
      } catch (error) { cleanupErrors.push(error); }
    }
    try { await side.stopServer(); } catch (error) { cleanupErrors.push(error); }
    try { await side.stopHost(); } catch (error) { cleanupErrors.push(error); }
    try { removeScratch(scratch.scratch); } catch (error) { cleanupErrors.push(error); }
    if (failure !== undefined) throw failure;
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'adoption fixture cleanup failed');
  }
});
