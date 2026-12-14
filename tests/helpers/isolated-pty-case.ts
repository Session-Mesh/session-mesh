// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {removeScratch} from '../mesh-server-lib.ts';
import {nativeProbe, REPO} from '../native-probe.ts';
import {nativePtyhost} from './native-ptyhost.ts';

/** Linux only: the inner Node runner is PID 1. Its exit tears down every child,
 * including independent PTYs. Only the outer runner owns and removes the scratch. */
export async function isolatedPtyCase(file: string, name: string, timeout: number,
    body: (isolated: boolean) => Promise<void>, options: {platform?: string} = {}): Promise<void> {
  if (process.platform !== 'linux') return body(false);
  if (process.env.MESH_PTY_CASE === name) {
    if (process.pid !== 1 || process.cwd() !== '/fixture' || !/^pid:\[\d+\]$/.test(process.env.MESH_PARENT_PID_NS ?? '') ||
        fs.readlinkSync('/proc/self/ns/pid') === process.env.MESH_PARENT_PID_NS) {
      throw new Error('PTY fixture requires its own PID namespace');
    }
    await body(true);
    fs.writeFileSync('/tmp/case-complete', name, {flag: 'wx'});
    return;
  }
  const [host, ...hostArgs] = nativePtyhost();
  const programs = {
    MESH_FRONT_ALL_WEB: nativeProbe('MESH_FRONT_ALL_WEB'),
    MESH_FRONT_FORWARD_WEB: nativeProbe('MESH_FRONT_FORWARD_WEB'),
    MESH_WEB_CMD: nativeProbe('MESH_WEB_CMD'),
    MESH_MESH_HISTORY_CMD: process.env.MESH_MESH_HISTORY_CMD || path.join(REPO, 'ocaml/_build/default/bin/mesh_history_main.exe'),
    MESH_PTYHOST_CMD: host!,
    ...(options.platform ? {MESH_MESH_PLATFORM_CMD: options.platform} : {}),
  };
  // Runner roles dispatch by invocation basename; standalone probes keep separate paths.
  const commandNames: Record<string, string> = {
    MESH_WEB_CMD: 'mesh-web', MESH_MESH_HISTORY_CMD: 'mesh-history', MESH_PTYHOST_CMD: 'mesh-ptyhost',
    MESH_MESH_PLATFORM_CMD: 'mesh-platform',
  };
  const fixtureHome = '/fixture-home';
  const args = ['--unshare-all', '--as-pid-1', '--new-session', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64', '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
    '--proc', '/proc', '--dev', '/dev', '--dir', fixtureHome, '--setenv', 'HOME', fixtureHome,
    '--setenv', 'PATH', '/runtime:/usr/bin:/bin', '--setenv', 'SHELL', '/bin/bash',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'LANGUAGE', 'en', '--setenv', 'EIO_BACKEND', 'posix',
    '--setenv', 'MESH_PARENT_PID_NS', fs.readlinkSync('/proc/self/ns/pid'), '--setenv', 'MESH_PTY_CASE', name,
    '--ro-bind', process.execPath, '/runtime/node'];
  for (const entry of ['agent-hooks.json', 'scripts', 'static', 'tests']) {
    args.push('--ro-bind', path.join(REPO, entry), '/fixture/' + entry);
  }
  for (const [key, program] of Object.entries(programs)) {
    const target = '/runtime/' + (commandNames[key] ?? key);
    args.push('--ro-bind', fs.realpathSync(program), target, '--setenv', key,
      key === 'MESH_PTYHOST_CMD' ? [target, ...hostArgs].join(' ') : target);
  }
  const pattern = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-case-'));
  fs.writeFileSync(path.join(scratch, 'passwd'), 'fixture:x:' + process.getuid!() + ':' + process.getgid!() + ':Fixture:' + fixtureHome + ':/bin/bash\n');
  fs.writeFileSync(path.join(scratch, 'group'), 'fixture:x:' + process.getgid!() + ':\n');
  args.push('--ro-bind', path.join(scratch, 'passwd'), '/etc/passwd', '--ro-bind', path.join(scratch, 'group'), '/etc/group',
    '--bind', scratch, '/tmp', '--chdir', '/fixture', '--', '/runtime/node',
    '--experimental-strip-types', '--experimental-test-isolation=none', '--test-force-exit', '--test',
    '--test-name-pattern=^' + pattern + '$', '/fixture/tests/' + path.basename(file));
  const result = spawnSync('/usr/bin/bwrap', args, {
    env: {PATH: '/usr/bin:/bin'}, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
  });
  const receipt = path.join(scratch, 'case-complete');
  if (result.error || result.status !== 0 || !fs.existsSync(receipt) || fs.readFileSync(receipt, 'utf8') !== name) {
    throw Object.assign(new Error('isolated PTY case failed; retained ' + scratch + '\n' +
      [result.error, result.signal, result.status, result.stdout, result.stderr].join('\n')), {scratch});
  }
  removeScratch(scratch);
}
