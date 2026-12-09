// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// install.sh --pair on Linux (scripts/install-linux-pair.sh): mesh-web in front of server.py as
// two systemd user units, and back to server.py alone. Releases, the fake systemctl (unit states
// in a directory) and the fake GitHub are those of tests/install-release-lib.ts; nothing reaches a
// real service manager, port or account.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import {CURL, current, downloaded, fixture, installed, publish, run, running, setLatest, systemctl, unit} from './install-release-lib.ts';

const WEB = 'session-mesh.service';
const BACKEND = 'session-mesh-backend.service';
const FRONT = 'session-mesh-web.service';
const PTY = 'session-mesh-pty.service';
// FAKE_FRONT_DOWN=1: the web port does not answer while the front unit runs; FAKE_WEB_DOWN=1: it never answers.
const FRONT_DOWN_CURL = `[[ -n \${FAKE_WEB_DOWN:-} && $* == *127.0.0.1* ]] && exit 7\n[[ -n \${FAKE_FRONT_DOWN:-} && $* == *127.0.0.1* && -f $FAKE_STATE/${FRONT} ]] && exit 7\n${CURL}`;
const systemdQuote = (value: string) => `$'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

const isRunning = (fx: ReturnType<typeof fixture>, name: string) => fs.existsSync(path.join(fx.state, name));
const present = (fx: ReturnType<typeof fixture>, name: string) => fs.existsSync(path.join(fx.units, name));
// The systemctl calls that change a unit's state, in order.
const changes = (calls: string) => systemctl(calls).filter((line) => / (start|stop|restart) /.test(line));
const WEB_ENV_LINE = '-%h/.config/session-mesh/web.env';
const SESSION_VARIABLES = 'DECK_SESSION DECK_SESSION_TOKEN DECK_HOST DECK_PORT MESH_SESSION MESH_SESSION_TOKEN';
const directive = (text: string, key: string) => text.split('\n').filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));

// v1.0.0 installed from its downloaded install.sh in standalone mode (--pair disable), the PTY
// host then running.
function installedPair(env: Record<string, string> = {}) {
  const fx = fixture({curl: FRONT_DOWN_CURL});
  publish(fx, 'v1.0.0');
  const first = run(fx, downloaded(fx, 'v1.0.0'), ['--pair', 'disable'], env);
  assert.equal(first.status, 0, first.output);
  running(fx, PTY);
  return {fx, first};
}

// The token and cookie generation a standalone server.py left in the default configuration
// directory (written here on the first call): their bytes and inode, to compare after a migration.
function signedIn(fx: ReturnType<typeof fixture>, write = true) {
  const conf = path.join(fx.home, '.config/session-mesh');
  if (write) {
    fs.mkdirSync(conf, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(conf, 'token'), 't'.repeat(32) + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(conf, 'cookie-generation'), '3\n', {mode: 0o600});
  }
  return ['token', 'cookie-generation'].map((name) => {
    const file = path.join(conf, name);
    const info = fs.statSync(file);
    return {name, text: fs.readFileSync(file, 'utf8'), ino: info.ino, mode: info.mode & 0o777};
  });
}

function enable(fx: ReturnType<typeof fixture>, env: Record<string, string> = {}) {
  const done = run(fx, installed(fx), ['--pair', 'enable'], env);
  assert.equal(done.status, 0, done.output);
  return done;
}

describe('install.sh --pair (Linux): mesh-web in front of server.py', () => {
  test('a port with leading zeroes is refused before starting a pair', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const done = run(fx, downloaded(fx, 'v1.0.0'), [], {MESH_PORT: '007690'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /MESH_PORT must be a port number/);
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(!isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
  });
  test('a first install runs the pair: both units enabled and started, session-mesh.service disabled', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'));
    assert.equal(first.status, 0, first.output);
    assert.ok(present(fx, BACKEND) && present(fx, FRONT) && present(fx, WEB));
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.ok(systemctl(first.calls).includes(`systemctl --user enable ${PTY} ${BACKEND} ${FRONT}`));
    const backendStart = first.calls.indexOf(`systemctl --user start ${BACKEND}`);
    const readiness = first.calls.indexOf('--unix-socket');
    const frontStart = first.calls.indexOf(`systemctl --user start ${FRONT}`);
    assert.ok(backendStart >= 0 && backendStart < readiness && readiness < frontStart, 'backend answers before the first front start');
    assert.match(first.stdout, /pair mode: mesh-web/);
    const status = run(fx, installed(fx), ['--pair', 'status']);
    assert.equal(status.status, 0, status.output);
    assert.match(status.stdout, /runs in pair mode/);
    assert.deepEqual(changes(status.calls), []);
  });

  test('first install probes the manager runtime until the backend answers', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const managerRuntime = path.join(fx.root, 'manager-runtime');
    const socket = path.join(managerRuntime, 'session-mesh', 'web-7690.sock');
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {
      MESH_RUNTIME_DIR: path.join(fx.root, 'shell-runtime'),
      FAKE_MANAGER_RUNTIME: managerRuntime,
      FAKE_MANAGER_XDG: path.join(fx.root, 'manager-xdg'),
      FAKE_EXPECT_SOCKET: socket,
      FAKE_BACKEND_FAILS: '2',
    });
    assert.equal(first.status, 0, first.output);
    const calls = first.calls.split('\n');
    const frontStart = calls.indexOf(`systemctl --user start ${FRONT}`);
    const probes = calls.slice(0, frontStart).filter((line) => line.startsWith('curl ') && line.includes('--unix-socket'));
    assert.equal(probes.length, 3);
    for (const probe of probes) assert.ok(probe.includes(`--unix-socket ${socket} `), probe);
    const afterStart = calls.slice(frontStart + 1).filter((line) => line.startsWith('curl ') && line.includes('--unix-socket'));
    assert.equal(afterStart.length, 1, 'the existing post-start readiness check also runs');
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND));
  });

  for (const managerVariable of ['MESH_RUNTIME_DIR', 'XDG_RUNTIME_DIR']) {
    test(`first install decodes quoted ${managerVariable} from the manager environment`, () => {
      const fx = fixture({curl: FRONT_DOWN_CURL});
      publish(fx, 'v1.0.0');
      const managerRuntime = path.join(fx.root, 'manager runtime');
      const socket = path.join(managerRuntime, 'session-mesh', 'web-7690.sock');
      const managerValue = managerVariable === 'MESH_RUNTIME_DIR'
        ? {FAKE_MANAGER_RUNTIME: managerRuntime} : {FAKE_MANAGER_XDG: managerRuntime};
      const first = run(fx, downloaded(fx, 'v1.0.0'), [], {
        MESH_RUNTIME_DIR: path.join(fx.root, 'shell-runtime'),
        FAKE_MANAGER_QUOTED: managerVariable,
        FAKE_EXPECT_SOCKET: socket,
        ...managerValue,
      });
      assert.equal(first.status, 0, first.output);
      assert.ok(first.calls.includes(`--unix-socket ${socket} http://localhost/`), first.calls);
      assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND));
    });
  }

  test('quoted manager runtime escapes stay literal and decode backslashes and apostrophes', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const marker = path.join(fx.root, 'manager-value-was-evaluated');
    const shellShaped = `$(touch ${marker})`;
    const managerRuntime = path.join(fx.root, `manager runtime ' \\ ${shellShaped}`);
    const socket = `${managerRuntime}/session-mesh/web-7690.sock`;
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {
      MESH_RUNTIME_DIR: path.join(fx.root, 'shell-runtime'),
      FAKE_MANAGER_RUNTIME: managerRuntime,
      FAKE_MANAGER_QUOTED: 'MESH_RUNTIME_DIR',
      FAKE_MANAGER_QUOTED_VALUE: systemdQuote(managerRuntime),
      FAKE_EXPECT_SOCKET: socket,
    });
    assert.equal(first.status, 0, first.output);
    assert.ok(first.calls.includes(`--unix-socket ${socket} http://localhost/`), first.calls);
    assert.equal(fs.existsSync(marker), false, 'shell-shaped text from the manager stays literal');
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND));
  });

  test('a first install whose backend never answers falls back without starting the front', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BACKEND_DOWN: '1'});
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /this first install runs standalone mode/);
    assert.ok(isRunning(fx, WEB));
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(!systemctl(first.calls).includes(`systemctl --user start ${FRONT}`));
    assert.equal(first.calls.split('\n').filter((line) => line.startsWith('curl ') && line.includes('--unix-socket')).length, 20);
  });

  test('a first install whose pair does not answer runs standalone, with a warning, and succeeds', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /this first install runs standalone mode \(server\.py alone\).*--pair enable/);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(isRunning(fx, WEB) && !isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
    assert.ok(systemctl(first.calls).includes(`systemctl --user enable ${PTY} ${WEB}`));
  });

  test('a first install whose pair and then standalone mode do not answer is refused: nothing to go back to, not kept', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_WEB_DOWN: '1'});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /installer: pair mode \(mesh-web in front of server\.py\) was not kept: it did not answer on 127\.0\.0\.1:\d+, neither does standalone mode \(server\.py alone\), and there is no earlier installation to go back to \(logs: journalctl --user -u /);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
  });

  test('a first install with --pair disable stays standalone: no pair unit, session-mesh.service enabled and running', () => {
    const {fx, first} = installedPair();
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(isRunning(fx, WEB));
    assert.ok(systemctl(first.calls).includes(`systemctl --user enable ${PTY} ${WEB}`));
    assert.doesNotMatch(first.calls, /session-mesh-(web|backend)\.service/);
    const status = run(fx, installed(fx), ['--pair', 'status']);
    assert.equal(status.status, 0, status.output);
    assert.match(status.stdout, /runs in standalone mode/);
    assert.match(status.stdout, new RegExp(`${FRONT}: not installed`));
    assert.deepEqual(changes(status.calls), []);
  });

  test('--pair enable writes both units with the ownership flags, the ordering and the refusal status', () => {
    const {fx} = installedPair();
    enable(fx);
    const share = path.join(fx.home, '.local/share/session-mesh/current');
    const backend = unit(fx, BACKEND);
    assert.deepEqual(directive(backend, 'ExecStart'), [`:"${share}/bin/mesh-python" "${share}/app/server.py"`]);
    assert.deepEqual(directive(backend, 'Environment'), ['"MESH_PORT=7690"', '"MESH_FRONT=1"', '"MESH_FRONT_OWNS_STATE=1"']);
    assert.deepEqual(directive(backend, 'Conflicts'), [WEB]);
    assert.deepEqual(directive(backend, 'PartOf'), [`${FRONT} ${PTY}`]);
    assert.match(directive(backend, 'After')[0], new RegExp(`\\b${WEB}\\b`));
    const front = unit(fx, FRONT);
    assert.deepEqual(directive(front, 'ExecStart'), [`:"${share}/bin/mesh-web" "${share}/app/static"`]);
    assert.deepEqual(directive(front, 'Environment'), ['"MESH_PORT=7690"']);
    assert.deepEqual(directive(front, 'EnvironmentFile'), ['-%h/.config/session-mesh/web.env'], 'optional file for MESH_WHISPER_* and MESH_NODE');
    assert.deepEqual(directive(backend, 'EnvironmentFile'), ['-%h/.config/session-mesh/web.env'], 'server.py gets the configuration and runtime directories of mesh-web');
    const session = 'DECK_SESSION DECK_SESSION_TOKEN DECK_HOST DECK_PORT MESH_SESSION MESH_SESSION_TOKEN';
    assert.deepEqual(directive(backend, 'UnsetEnvironment'), ['MESH_WHISPER_URL', session], 'mesh-web serves dictation');
    assert.deepEqual(directive(front, 'UnsetEnvironment'), [session], 'the variables of a mesh session are never the web server\'s');
    // Disabled in pair mode: without either line, so that an older installer still reads it.
    assert.deepEqual(directive(unit(fx, WEB), 'UnsetEnvironment'), []);
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), [], 'an older installer refuses an EnvironmentFile= line');
    for (const text of [front, backend]) assert.deepEqual(directive(text, 'UMask'), ['0077']);
    assert.deepEqual(directive(front, 'Conflicts'), [WEB]);
    assert.deepEqual(directive(front, 'RestartPreventExitStatus'), ['75']);
    assert.deepEqual(directive(unit(fx, WEB), 'RestartPreventExitStatus'), ['75']);
    assert.deepEqual(directive(backend, 'RestartPreventExitStatus'), [], 'server.py behind mesh-web opens no store');
    assert.ok(Number(directive(front, 'TimeoutStopSec')[0]) > 10, 'mesh-web stops within 10 s: its unit must wait longer');
    // mesh-web starts after the backend and wants it, but does not require it: it starts and
    // refuses cleanly when server.py is down.
    assert.deepEqual(directive(front, 'Wants'), [`${PTY} ${BACKEND}`]);
    assert.match(directive(front, 'After')[0], new RegExp(`\\b${BACKEND}\\b`));
    for (const text of [front, backend]) {
      assert.deepEqual(directive(text, 'Requires'), []);
      assert.deepEqual(directive(text, 'BindsTo'), []);
      assert.deepEqual(directive(text, 'RuntimeDirectory'), [], 'the PTY unit owns the runtime directory');
    }
    assert.ok(present(fx, WEB), 'session-mesh.service stays, the unit --pair disable starts again');
  });

  test('--pair enable stops server.py, then starts the backend before mesh-web; it is idempotent', () => {
    const {fx} = installedPair();
    const done = enable(fx);
    assert.deepEqual(changes(done.calls), [`systemctl --user stop ${WEB}`, `systemctl --user stop ${FRONT}`,
      `systemctl --user stop ${BACKEND}`, `systemctl --user start ${BACKEND}`, `systemctl --user start ${FRONT}`]);
    assert.ok(systemctl(done.calls).includes(`systemctl --user disable ${WEB}`));
    assert.ok(systemctl(done.calls).includes(`systemctl --user enable ${PTY} ${BACKEND} ${FRONT}`));
    assert.ok(isRunning(fx, BACKEND) && isRunning(fx, FRONT) && !isRunning(fx, WEB) && isRunning(fx, PTY));
    assert.match(done.stdout, /pair mode: mesh-web/);
    assert.match(done.stdout, /journalctl --user -u session-mesh-web -u session-mesh-backend -f/);
    const units = {backend: unit(fx, BACKEND), front: unit(fx, FRONT), web: unit(fx, WEB)};
    const again = enable(fx);
    assert.deepEqual({backend: unit(fx, BACKEND), front: unit(fx, FRONT), web: unit(fx, WEB)}, units);
    assert.ok(isRunning(fx, BACKEND) && isRunning(fx, FRONT) && !isRunning(fx, WEB));
    assert.doesNotMatch(again.calls, new RegExp(`(start|restart) ${WEB}`));
    const status = run(fx, installed(fx), ['--pair', 'status']);
    assert.match(status.stdout, /runs in pair mode/);
    assert.match(status.stdout, new RegExp(`${FRONT}: active`));
    assert.match(status.stdout, new RegExp(`${WEB}: inactive`));
  });

  test('--pair disable stops mesh-web before the backend, starts server.py and removes the pair units; it is idempotent', () => {
    const {fx} = installedPair();
    enable(fx);
    const done = run(fx, installed(fx), ['--pair', 'disable']);
    assert.equal(done.status, 0, done.output);
    assert.deepEqual(changes(done.calls), [`systemctl --user stop ${FRONT}`, `systemctl --user stop ${BACKEND}`,
      `systemctl --user restart ${WEB}`]);
    assert.ok(systemctl(done.calls).includes(`systemctl --user enable ${PTY} ${WEB}`));
    assert.ok(systemctl(done.calls).includes(`systemctl --user disable ${FRONT} ${BACKEND}`));
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(isRunning(fx, WEB) && !isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
    assert.match(done.stdout, /standalone mode: server\.py/);
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), [WEB_ENV_LINE], 'standalone mode reads web.env');
    assert.deepEqual(directive(unit(fx, WEB), 'UnsetEnvironment'), [SESSION_VARIABLES]);
    const again = run(fx, installed(fx), ['--pair', 'disable']);
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(changes(again.calls), [`systemctl --user restart ${WEB}`]);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT) && isRunning(fx, WEB));
  });

  test('a rerun and an upgrade keep the pair mode, with the units refreshed', () => {
    const {fx} = installedPair();
    enable(fx);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(present(fx, FRONT) && isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.doesNotMatch(rerun.calls, new RegExp(`(start|restart) ${WEB}`));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(present(fx, FRONT) && present(fx, BACKEND));
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.deepEqual(changes(upgrade.calls), [`systemctl --user stop ${WEB}`, `systemctl --user stop ${FRONT}`,
      `systemctl --user stop ${BACKEND}`, `systemctl --user start ${BACKEND}`, `systemctl --user start ${FRONT}`]);
  });

  // A standalone install moves to the pair on its next run without --pair: the same port, the same
  // configuration directory, and the token and cookie generation as they were (same file, same
  // bytes), so browsers that are signed in stay signed in.
  test('a rerun of a standalone install moves it to the pair, with its port, token and cookie generation', () => {
    const {fx} = installedPair({MESH_PORT: '7711'});
    const secrets = signedIn(fx);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.match(rerun.stdout, /moved from standalone mode to pair mode/);
    const callsBeforeFront = rerun.calls.split(`systemctl --user start ${FRONT}`)[0];
    assert.ok(!callsBeforeFront.includes('--unix-socket'), 'migration keeps its existing startup order');
    assert.ok(present(fx, FRONT) && present(fx, BACKEND) && present(fx, WEB));
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    for (const name of [WEB, FRONT, BACKEND]) assert.deepEqual(directive(unit(fx, name), 'Environment').filter((e) => e.includes('MESH_PORT')), ['"MESH_PORT=7711"'], name);
    assert.ok(systemctl(rerun.calls).includes(`systemctl --user disable ${WEB}`));
    assert.deepEqual(changes(rerun.calls), [`systemctl --user stop ${WEB}`, `systemctl --user stop ${FRONT}`,
      `systemctl --user stop ${BACKEND}`, `systemctl --user start ${BACKEND}`, `systemctl --user start ${FRONT}`]);
    assert.deepEqual(signedIn(fx, false), secrets, 'the token and the cookie generation are untouched');
    const again = run(fx, installed(fx));
    assert.equal(again.status, 0, again.output);
    assert.doesNotMatch(again.stdout, /moved from standalone mode/);
  });

  test('an upgrade of a standalone install moves it to the pair', () => {
    const {fx} = installedPair();
    const secrets = signedIn(fx);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.match(upgrade.stdout, /moved from standalone mode to pair mode/);
    assert.ok(present(fx, FRONT) && present(fx, BACKEND) && isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.deepEqual(signedIn(fx, false), secrets);
  });

  test('--upgrade --pair disable upgrades a standalone install and keeps it standalone', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade', '--pair', 'disable']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND) && isRunning(fx, WEB));
    assert.doesNotMatch(upgrade.calls, /session-mesh-(web|backend)\.service/);
  });

  test('a migration whose pair does not answer keeps standalone mode, with a warning, and succeeds', () => {
    const {fx} = installedPair();
    const secrets = signedIn(fx);
    const rerun = run(fx, installed(fx), [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(rerun.status, 0, rerun.output);
    assert.match(rerun.stdout, /this install keeps standalone mode \(server\.py alone\) instead of moving to pair mode; once that is fixed, switch with: .*--pair enable/);
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND) && isRunning(fx, WEB));
    assert.deepEqual(signedIn(fx, false), secrets);
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), [WEB_ENV_LINE], 'rendered for the mode it stays in');
  });

  test('--upgrade --pair disable is refused in pair mode before anything is downloaded', () => {
    const {fx} = installedPair();
    enable(fx);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const refused = run(fx, installed(fx), ['--upgrade', '--pair', 'disable']);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.stderr, /this account runs in pair mode: switch first \(.*--pair disable\), then upgrade; nothing was changed/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.deepEqual(changes(refused.calls), []);
    assert.doesNotMatch(refused.calls, /curl .*https:/);
  });

  test('a --rollback of a standalone install stays standalone', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    assert.equal(run(fx, installed(fx), ['--upgrade', '--pair', 'disable']).status, 0);
    const back = run(fx, installed(fx), ['--rollback']);
    assert.equal(back.status, 0, back.output);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND) && isRunning(fx, WEB));
    assert.doesNotMatch(back.calls, /session-mesh-(web|backend)\.service/);
  });

  test('a pair that does not answer goes back to standalone server.py', () => {
    const {fx} = installedPair();
    const done = run(fx, installed(fx), ['--pair', 'enable'], {FAKE_FRONT_DOWN: '1'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /pair mode \(mesh-web in front of server\.py\) was not kept.*standalone mode \(server\.py alone\) runs again/);
    assert.deepEqual(changes(done.calls).slice(-3), [`systemctl --user stop ${FRONT}`, `systemctl --user stop ${BACKEND}`,
      `systemctl --user restart ${WEB}`]);
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(isRunning(fx, WEB) && !isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
    assert.ok(systemctl(done.calls).includes(`systemctl --user enable ${PTY} ${WEB}`));
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), [WEB_ENV_LINE], 'rendered again for standalone mode');
    assert.deepEqual(directive(unit(fx, WEB), 'UnsetEnvironment'), [SESSION_VARIABLES]);
  });

  test('a pair install writes session-mesh.service without web.env, which --pair disable adds back', () => {
    const {fx} = installedPair();
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), [WEB_ENV_LINE], 'standalone install');
    enable(fx);
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), []);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), [], 'a rerun in pair mode');
    const back = run(fx, installed(fx), ['--pair', 'disable']);
    assert.equal(back.status, 0, back.output);
    assert.deepEqual(directive(unit(fx, WEB), 'EnvironmentFile'), [WEB_ENV_LINE]);
    assert.deepEqual(directive(unit(fx, WEB), 'UnsetEnvironment'), [SESSION_VARIABLES]);
  });

  test('a healthy front with an unavailable backend goes back to standalone', () => {
    const {fx} = installedPair();
    const managerRuntime = path.join(fx.root, 'manager-runtime');
    const done = run(fx, installed(fx), ['--pair', 'enable'], {
      FAKE_BACKEND_DOWN: '1', FAKE_MANAGER_RUNTIME: managerRuntime,
      MESH_RUNTIME_DIR: path.join(fx.root, 'shell-runtime'),
    });
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /pair mode .* was not kept/);
    assert.ok(done.calls.includes(`--unix-socket ${managerRuntime}/session-mesh/web-7690.sock http://localhost/`));
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(isRunning(fx, WEB) && !isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
  });

  test('automatic pair falls back if its backend is unavailable', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const done = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BACKEND_DOWN: '1'});
    assert.equal(done.status, 0, done.output);
    assert.match(done.output, /this first install runs standalone mode/);
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND) && isRunning(fx, WEB));
  });

  test('in pair mode, a rollback to a release without mesh-web is refused before current moves', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.2.0');
    setLatest(fx, 'v1.2.0');
    assert.equal(run(fx, installed(fx), ['--upgrade']).status, 0);
    enable(fx);
    // v1.0.0 as a release from before mesh-web was bundled
    fs.rmSync(path.join(fx.share, 'releases/v1.0.0/bin/mesh-web'));
    const rollback = run(fx, installed(fx), ['--rollback']);
    assert.equal(rollback.status, 1, rollback.output);
    assert.match(rollback.stderr, /pair mode and release v1\.0\.0 has no mesh-web/);
    assert.equal(current(fx), 'releases/v1.2.0');
    assert.deepEqual(changes(rollback.calls), []);
  });

  test('in pair mode, --upgrade --to an older release is refused before its installer runs', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    assert.equal(run(fx, installed(fx), ['--upgrade']).status, 0);
    enable(fx);
    const downgrade = run(fx, installed(fx), ['--upgrade', '--to', 'v1.0.0']);
    assert.equal(downgrade.status, 1, downgrade.output);
    assert.match(downgrade.stderr, /pair mode, and v1\.0\.0 is older than the installed v1\.1\.0/);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.deepEqual(changes(downgrade.calls), []);
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
  });

  test('--rollback in pair mode restarts the pair, not server.py alone', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    assert.equal(run(fx, installed(fx), ['--upgrade']).status, 0);
    enable(fx);
    const rollback = run(fx, installed(fx), ['--rollback']);
    assert.equal(rollback.status, 0, rollback.output);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
  });

  test('--uninstall in pair mode stops mesh-web, then the backend, and leaves no web unit', () => {
    const {fx} = installedPair();
    enable(fx);
    const done = run(fx, installed(fx), ['--uninstall']);
    assert.equal(done.status, 0, done.output);
    assert.deepEqual(changes(done.calls), [`systemctl --user stop ${FRONT}`, `systemctl --user stop ${BACKEND}`]);
    assert.ok(systemctl(done.calls).includes(`systemctl --user disable ${FRONT} ${BACKEND}`));
    assert.ok(!present(fx, WEB) && !present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(present(fx, PTY), 'the PTY host, and its sessions, stay');
  });

  test('a drop-in of session-mesh.service that sets the environment refuses --pair enable without a terminal or --migrate-dropins', () => {
    const {fx} = installedPair();
    const dropins = path.join(fx.units, `${WEB}.d`);
    fs.mkdirSync(dropins);
    fs.writeFileSync(path.join(dropins, 'port.conf'), '[Service]\nEnvironment=MESH_CONF_DIR=/elsewhere\n');
    const done = run(fx, installed(fx), ['--pair', 'enable']);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stdout, /port\.conf\n.*\n\s+-> web\.env: MESH_CONF_DIR=\/elsewhere/);
    assert.match(done.stderr, /session-mesh\.service has drop-ins that pair mode does not read .*--pair enable with --migrate-dropins/);
    assert.ok(fs.existsSync(path.join(dropins, 'port.conf')));
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    assert.deepEqual(changes(done.calls), []);
  });

  test('a pair unit that is not the installer\'s own is refused', () => {
    const {fx} = installedPair();
    enable(fx);
    fs.mkdirSync(path.join(fx.units, `${FRONT}.d`));
    const done = run(fx, installed(fx));
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /session-mesh-web\.service is not the unit this installer writes/);
    assert.deepEqual(changes(done.calls), []);
  });

  test('the switch waits for the store lock that server.py held, then starts the pair', async () => {
    await lockWait(false);
  });

  test('the switch waits for the store lock in MESH_CONF_DIR when it is set', async () => {
    await lockWait(true);
  });

  async function lockWait(custom: boolean) {
    const {fx} = installedPair();
    const conf = custom ? path.join(fx.root, 'conf') : path.join(fx.home, '.config/session-mesh');
    fs.mkdirSync(conf, {recursive: true, mode: 0o700});
    const lock = path.join(conf, 'session-requests.sqlite3.lock');
    // A stand-in for a server.py still stopping: it holds the lock for 2 s.
    const holder = spawn(process.env.MESH_PYTHON || 'python3', ['-c', `import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
print("held", flush=True)
time.sleep(2)`, lock], {stdio: ['ignore', 'pipe', 'inherit']});
    await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()));
    const started = Date.now();
    const done = enable(fx, custom ? {MESH_CONF_DIR: conf} : {});
    assert.ok(Date.now() - started >= 1000, 'the installer waited for the lock');
    assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND), done.output);
    await new Promise((resolve) => holder.once('exit', resolve));
  }

  test('--pair is refused with other options', () => {
    const {fx} = installedPair();
    for (const args of [['--pair'], ['--pair', 'on'], ['--pair', 'status', '--upgrade'], ['--pair', 'enable', '--upgrade'], ['--pair', 'enable', '--uninstall'],
      ['--pair', 'disable', '--rollback'], ['--pair', 'status', '--tailscale'], ['--pair', 'enable', '--restart-pty']]) {
      const done = run(fx, installed(fx), args);
      assert.equal(done.status, 2, `${args.join(' ')}: ${done.output}`);
    }
  });
});
