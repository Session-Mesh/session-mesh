// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// install.sh --pair on Linux (scripts/install-linux-pair.sh): mesh-web alone on the web port as a
// systemd user unit (the backend unit of an earlier pair removed). Python-free targets refuse
// standalone mode. Releases, the fake systemctl (unit states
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
const systemdUnitQuote = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
const legacyBackendUnit = (root = '/x', python = '/x/bin/mesh-python', port = '7690', front = FRONT, opam = '') => `[Unit]
Description=session-mesh web backend (server.py behind mesh-web, pair mode)
Wants=session-mesh-pty.service
# Ordered after the standalone web server, which it conflicts with: a stop job runs before a start
# job only between ordered units, so the standalone server.py has released the session-request
# store before this one starts, and the other way round.
After=network.target session-mesh-pty.service session-mesh.service
Conflicts=session-mesh.service
# Stopped and restarted with mesh-web. Restarted with the PTY host too: its RuntimeDirectory= is
# removed on stop, and with it this server's socket web-<port>.sock.
PartOf=${front} session-mesh-pty.service

[Service]
ExecStart=:"${python}" "${root}/server.py"
Environment="MESH_PORT=${port}"
Environment="MESH_FRONT=1"
Environment="MESH_FRONT_OWNS_STATE=1"
${opam ? `Environment="MESH_OPAM_SWITCH=${opam}"\n` : ''}Restart=on-failure

[Install]
WantedBy=default.target
`;

const isRunning = (fx: ReturnType<typeof fixture>, name: string) => fs.existsSync(path.join(fx.state, name));
const isEnabled = (fx: ReturnType<typeof fixture>, name: string) => fs.existsSync(path.join(fx.state, `enabled.${name}`));
const enabledState = (fx: ReturnType<typeof fixture>, name: string) =>
  isEnabled(fx, name) ? fs.readFileSync(path.join(fx.state, `enabled.${name}`), 'utf8').trim() : 'disabled';
const enableUnit = (fx: ReturnType<typeof fixture>, name: string, state = 'enabled') =>
  fs.writeFileSync(path.join(fx.state, `enabled.${name}`), `${state}\n`);
const present = (fx: ReturnType<typeof fixture>, name: string) => fs.existsSync(path.join(fx.units, name));
// The systemctl calls that change a unit's state, in order.
const changes = (calls: string) => systemctl(calls).filter((line) => / (start|stop|restart) /.test(line));
const directive = (text: string, key: string) => text.split('\n').filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));

// v1.0.0 installed from its downloaded install.sh in pair-only mode, the PTY host then running.
function installedPair(env: Record<string, string> = {}) {
  const fx = fixture({curl: FRONT_DOWN_CURL});
  publish(fx, 'v1.0.0');
  const first = run(fx, downloaded(fx, 'v1.0.0'), [], env);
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

function legacyStandaloneUpgrade(percentHome = false) {
  const fx = fixture({curl: FRONT_DOWN_CURL});
  if (percentHome) {
    const home = `${fx.home}%home`;
    fs.renameSync(fx.home, home);
    fx.home = home;
    fx.share = path.join(home, '.local/share/session-mesh');
    fx.units = path.join(home, '.config/systemd/user');
  }
  publish(fx, 'v1.0.0');
  const first = run(fx, downloaded(fx, 'v1.0.0'));
  assert.equal(first.status, 0, first.output);
  const old = path.join(fx.share, 'releases/v1.0.0');
  const python = path.join(old, 'bin/mesh-python');
  fs.writeFileSync(python, '#!/bin/sh\nexit 0\n', {mode: 0o700});
  fs.writeFileSync(path.join(old, 'app/server.py'), '# old web server\n');
  fs.rmSync(path.join(fx.units, FRONT));
  fs.rmSync(path.join(fx.state, FRONT));
  const service = path.join(fx.units, WEB);
  fs.writeFileSync(service, `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:"${systemdUnitQuote(python)}" "${systemdUnitQuote(path.join(fx.share, 'current/app/server.py'))}"\nEnvironment="MESH_PORT=7711"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`);
  running(fx, WEB);
  enableUnit(fx, WEB);
  const dropin = path.join(fx.units, `${WEB}.d/override.conf`);
  fs.mkdirSync(path.dirname(dropin), {recursive: true});
  fs.writeFileSync(dropin, '[Service]\nEnvironment=MESH_CONF_DIR=/var/lib/session-mesh\nUMask=0077\n');
  publish(fx, 'v1.1.0', {noPython: true});
  setLatest(fx, 'v1.1.0');
  return {fx, service, dropin, server: path.join(old, 'app/server.py')};
}

describe('install.sh --pair (Linux): mesh-web alone', () => {
  test('--upgrade --migrate-dropins validates the old standalone unit before download, then migrates in the second stage', () => {
    const {fx, service, dropin} = legacyStandaloneUpgrade();
    const upgrade = run(fx, installed(fx), ['--upgrade', '--migrate-dropins']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(!fs.existsSync(service));
    assert.ok(!fs.existsSync(dropin));
    assert.match(fs.readFileSync(path.join(fx.home, '.config/session-mesh/web.env'), 'utf8'), /^MESH_CONF_DIR=\/var\/lib\/session-mesh$/m);
    assert.match(unit(fx, FRONT), /^Environment="MESH_PORT=7711"$/m);
    assert.match(upgrade.stdout, /moved from standalone mode to pair mode/);
    assert.match(upgrade.calls, /curl .*releases\/latest/);
  });

  test('--upgrade --migrate-dropins accepts a percent-quoted current release path', () => {
    const {fx} = legacyStandaloneUpgrade(true);
    const upgrade = run(fx, installed(fx), ['--upgrade', '--migrate-dropins']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.match(upgrade.stdout, /moved from standalone mode to pair mode/);
  });

  test('--upgrade --migrate-dropins refuses an unsupported drop-in before download or service changes', () => {
    const {fx, service, dropin} = legacyStandaloneUpgrade();
    fs.writeFileSync(dropin, '[Service]\nRestartSec=42\n');
    const before = fs.readFileSync(service);
    const refused = run(fx, installed(fx), ['--upgrade', '--migrate-dropins']);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.stderr, /unsupported setting.*nothing was changed/);
    assert.deepEqual(fs.readFileSync(service), before);
    assert.equal(fs.readFileSync(dropin, 'utf8'), '[Service]\nRestartSec=42\n');
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.doesNotMatch(refused.calls, /curl .*releases\/latest|systemctl --user (?:stop|start|disable|enable|daemon-reload)/);
  });

  test('--upgrade --migrate-dropins refuses a missing old Python runtime before download', () => {
    const {fx, service, dropin, server} = legacyStandaloneUpgrade();
    fs.rmSync(dropin);
    fs.rmSync(server);
    const before = fs.readFileSync(service);
    const refused = run(fx, installed(fx), ['--upgrade', '--migrate-dropins']);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.stderr, /interpreter or server\.py is missing.*nothing was changed/);
    assert.deepEqual(fs.readFileSync(service), before);
    assert.ok(!fs.existsSync(dropin));
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.doesNotMatch(refused.calls, /curl .*releases\/latest|systemctl --user (?:stop|start|disable|enable|daemon-reload)/);
  });

  test('a failed two-stage upgrade restores the old release before restarting its standalone service', () => {
    const {fx, service, dropin} = legacyStandaloneUpgrade();
    const before = fs.readFileSync(service);
    const oldDropin = fs.readFileSync(dropin);
    const failed = run(fx, installed(fx), ['--upgrade', '--migrate-dropins'], {FAKE_BAD_TAG: 'v1.1.0'});
    assert.equal(failed.status, 1, failed.output);
    assert.match(failed.stderr, /previously running standalone service was restored for rollback/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.deepEqual(fs.readFileSync(service), before);
    assert.deepEqual(fs.readFileSync(dropin), oldDropin);
    assert.ok(isRunning(fx, WEB));
    assert.ok(!present(fx, FRONT));
  });
  test('a port with leading zeroes is refused before starting a pair', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const done = run(fx, downloaded(fx, 'v1.0.0'), [], {MESH_PORT: '007690'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /MESH_PORT must be a port number/);
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(!isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
  });
  test('a first install runs mesh-web alone without a Python unit', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'));
    assert.equal(first.status, 0, first.output);
    assert.ok(!present(fx, BACKEND) && present(fx, FRONT) && !present(fx, WEB));
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.ok(systemctl(first.calls).includes(`systemctl --user enable ${PTY} ${FRONT}`));
    assert.doesNotMatch(first.calls, new RegExp(`(start|enable) ${BACKEND}`));
    assert.match(first.stdout, /pair mode: mesh-web/);
    const status = run(fx, installed(fx), ['--pair', 'status']);
    assert.equal(status.status, 0, status.output);
    assert.match(status.stdout, /runs in pair mode/);
    assert.deepEqual(changes(status.calls), []);
  });

  test('a first install whose mesh-web does not answer is refused without Python fallback', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /no Python server for standalone mode/);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT) && !present(fx, WEB));
  });

  test('a failed source-to-pair migration restores the exact legacy standalone unit', () => {
    for (const priorState of ['enabled', 'disabled', 'enabled-runtime']) {
      const fx = fixture({curl: FRONT_DOWN_CURL});
      publish(fx, 'v1.0.0');
      fs.mkdirSync(fx.units, {recursive: true});
      const old = path.join(fx.root, 'old-source');
      fs.mkdirSync(old);
      const python = path.join(old, 'python');
      fs.writeFileSync(python, '#!/bin/sh\nexit 0\n', {mode: 0o700});
      fs.writeFileSync(path.join(old, 'server.py'), '# old web server\n');
      const prior = `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:\"${python}\" \"${old}/server.py\"\nEnvironment=\"MESH_PORT=7690\"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`;
      fs.writeFileSync(path.join(fx.units, WEB), prior);
      running(fx, WEB);
      if (priorState !== 'disabled') enableUnit(fx, WEB, priorState);

      const migrated = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_FRONT_DOWN: '1'});

      assert.equal(migrated.status, 1, migrated.output);
      assert.match(migrated.stderr, /previously running standalone service was restored for rollback/);
      assert.equal(fs.readFileSync(path.join(fx.units, WEB), 'utf8'), prior);
      assert.ok(isRunning(fx, WEB) && !isRunning(fx, FRONT));
      assert.equal(enabledState(fx, WEB), priorState, `enabled state should return to ${priorState}`);
      assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    }
  });

  test('a first install whose pair and then standalone mode do not answer is refused: nothing to go back to, not kept', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_WEB_DOWN: '1'});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /installer: pair mode \(mesh-web\) was not kept: it did not answer on 127\.0\.0\.1:\d+, .* has no Python server for standalone mode/);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
  });

  test('a first install refuses --pair disable because no standalone server is bundled', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'), ['--pair', 'disable']);
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /has no Python server \(standalone mode\)/);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT) && !present(fx, WEB));
  });

  test('--pair enable writes mesh-web\'s unit alone, with the ordering and the refusal status', () => {
    const {fx} = installedPair();
    enable(fx);
    const share = path.join(fx.home, '.local/share/session-mesh/current');
    assert.ok(!present(fx, BACKEND), 'no Python server behind mesh-web');
    const front = unit(fx, FRONT);
    assert.deepEqual(directive(front, 'ExecStart'), [`:"${share}/bin/mesh-web" "${share}/app/static"`]);
    assert.deepEqual(directive(front, 'Environment'), ['"MESH_PORT=7690"']);
    assert.deepEqual(directive(front, 'EnvironmentFile'), ['-%h/.config/session-mesh/web.env'], 'optional file for MESH_WHISPER_* and MESH_NODE');
    assert.deepEqual(directive(front, 'Conflicts'), [WEB]);
    assert.deepEqual(directive(front, 'RestartPreventExitStatus'), ['75']);
    assert.ok(Number(directive(front, 'TimeoutStopSec')[0]) > 10, 'mesh-web stops within 10 s: its unit must wait longer');
    // mesh-web wants only the PTY host; it is ordered after a backend an earlier pair left running.
    assert.deepEqual(directive(front, 'Wants'), [PTY]);
    assert.match(directive(front, 'After')[0], new RegExp(`\\b${BACKEND}\\b`));
    for (const text of [front]) {
      assert.deepEqual(directive(text, 'Requires'), []);
      assert.deepEqual(directive(text, 'BindsTo'), []);
      assert.deepEqual(directive(text, 'RuntimeDirectory'), [], 'the PTY unit owns the runtime directory');
    }
    assert.ok(!present(fx, WEB), 'the Python server unit is not installed');
  });

  test('--pair enable is idempotent when mesh-web already runs', () => {
    const {fx} = installedPair();
    const done = enable(fx);
    assert.ok(!present(fx, WEB));
    assert.ok(systemctl(done.calls).includes(`systemctl --user enable ${PTY} ${FRONT}`));
    assert.ok(!isRunning(fx, BACKEND) && isRunning(fx, FRONT) && !isRunning(fx, WEB) && isRunning(fx, PTY));
    assert.match(done.stdout, /pair mode: mesh-web .*no Python server/);
    assert.match(done.stdout, /journalctl --user -u session-mesh-web -f/);
    const units = {front: unit(fx, FRONT)};
    const again = enable(fx);
    assert.deepEqual({front: unit(fx, FRONT)}, units);
    assert.ok(!present(fx, BACKEND) && isRunning(fx, FRONT) && !isRunning(fx, WEB));
    assert.doesNotMatch(again.calls, new RegExp(`(start|restart) ${WEB}`));
    const status = run(fx, installed(fx), ['--pair', 'status']);
    assert.match(status.stdout, /runs in pair mode/);
    assert.match(status.stdout, new RegExp(`${FRONT}: active`));
    assert.match(status.stdout, new RegExp(`${WEB}: not installed`));
  });

  test('--pair disable refuses when the release has no standalone Python server', () => {
    const {fx} = installedPair();
    enable(fx);
    const done = run(fx, installed(fx), ['--pair', 'disable']);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /no Python server \(standalone mode\)/);
    assert.deepEqual(changes(done.calls), []);
    assert.ok(present(fx, FRONT) && isRunning(fx, FRONT));
  });

  test('a rerun and an upgrade keep the pair mode, with the units refreshed', () => {
    const {fx} = installedPair();
    enable(fx);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(present(fx, FRONT) && isRunning(fx, FRONT) && !isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.doesNotMatch(rerun.calls, new RegExp(`(start|restart) ${WEB}`));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.deepEqual(changes(upgrade.calls), [`systemctl --user stop ${WEB}`, `systemctl --user stop ${FRONT}`,
      `systemctl --user stop ${BACKEND}`, `systemctl --user start ${FRONT}`]);
  });

  test('a bundle without a Python runs mesh-web alone and refuses standalone mode before any change', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0', {noPython: true});
    const refused = run(fx, downloaded(fx, 'v1.0.0'), ['--pair', 'disable']);
    assert.notEqual(refused.status, 0);
    assert.match(refused.output, /has no Python server \(standalone mode\), only mesh-web \(pair mode\).*--rollback/);
    assert.ok(!present(fx, WEB) && !present(fx, FRONT));
    const first = run(fx, downloaded(fx, 'v1.0.0'));
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /pair mode: mesh-web/);
    assert.ok(present(fx, FRONT) && isRunning(fx, FRONT) && !isRunning(fx, WEB));
    assert.ok(!present(fx, WEB));
    const disable = run(fx, installed(fx), ['--pair', 'disable']);
    assert.notEqual(disable.status, 0);
    assert.match(disable.output, /has no Python server/);
    assert.deepEqual(changes(disable.calls), []);
    assert.ok(isRunning(fx, FRONT));
  });

  test('a first install of a bundle without a Python whose mesh-web does not answer is refused, with no standalone fallback', () => {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0', {noPython: true});
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /installer: pair mode \(mesh-web\) was not kept: it did not answer on 127\.0\.0\.1:\d+, \S+ has no Python server for standalone mode \(server\.py alone\), and there is no earlier installation to go back to \(logs: journalctl --user -u /);
    assert.ok(!isRunning(fx, WEB) && !isRunning(fx, FRONT) && !present(fx, FRONT));
  });

  test('an upgrade to a bundle without a Python keeps mesh-web; rollback restores the prior pair release', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0', {noPython: true});
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, WEB));
    assert.match(upgrade.stdout, /pair mode: mesh-web/);
    const back = run(fx, installed(fx), ['--rollback']);
    assert.equal(back.status, 0, back.output);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, WEB), 'a rollback keeps the mode it finds');
  });

  test('a failed Python-free upgrade restores the standalone unit enabled at boot', () => {
    const {fx} = installedPair();
    assert.ok(fs.existsSync(path.join(fx.state, `enabled.${WEB}`)));
    publish(fx, 'v1.1.0', {noPython: true});
    setLatest(fx, 'v1.1.0');
    const failed = run(fx, installed(fx), ['--upgrade'], {FAKE_FRONT_DOWN: '1'});
    assert.equal(failed.status, 1, failed.output);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.ok(isRunning(fx, WEB) && !isRunning(fx, FRONT));
    assert.ok(fs.existsSync(path.join(fx.state, `enabled.${WEB}`)), 'rollback restores boot enablement');
    const calls = systemctl(failed.calls);
    assert.ok(calls.indexOf(`systemctl --user enable ${WEB}`) > calls.indexOf(`systemctl --user disable ${WEB}`));
  });

  test('a run in pair mode removes the backend unit an earlier pair left, after stopping it', () => {
    const {fx} = installedPair();
    enable(fx);
    // session-mesh-backend.service as an earlier installer wrote it, running behind mesh-web
    fs.writeFileSync(path.join(fx.units, BACKEND), legacyBackendUnit('/x/app', '/x/bin/mesh-python'));
    running(fx, BACKEND);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(!present(fx, BACKEND) && !isRunning(fx, BACKEND) && isRunning(fx, FRONT));
    assert.ok(systemctl(rerun.calls).includes(`systemctl --user disable ${BACKEND}`));
    assert.deepEqual(changes(rerun.calls).slice(-2), [`systemctl --user stop ${BACKEND}`, `systemctl --user start ${FRONT}`]);
    assert.match(rerun.stdout, /removed session-mesh-backend\.service: mesh-web answers every route/);
  });

  test('a run removes the backend unit from before the front service rename', () => {
    const {fx} = installedPair();
    enable(fx);
    fs.writeFileSync(path.join(fx.units, BACKEND), legacyBackendUnit('/x/app', '/x/bin/mesh-python', '7690', 'session-mesh-front.service'));
    running(fx, BACKEND);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(!present(fx, BACKEND) && !isRunning(fx, BACKEND) && isRunning(fx, FRONT));
    assert.ok(systemctl(rerun.calls).includes(`systemctl --user disable ${BACKEND}`));
  });

  test('a run recognizes a legacy backend with already escaped systemd values', () => {
    const {fx} = installedPair();
    enable(fx);
    fs.writeFileSync(path.join(fx.units, BACKEND),
      legacyBackendUnit('/x/mesh%%case&more', '/x/bin/mesh-python', '7690', FRONT, 'switch\\\\name'));
    running(fx, BACKEND);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(!present(fx, BACKEND) && !isRunning(fx, BACKEND));
    assert.ok(isRunning(fx, FRONT));
  });

  test('a run accepts an escaped quote in a recorded opam switch', () => {
    const {fx} = installedPair();
    enable(fx);
    fs.writeFileSync(path.join(fx.units, BACKEND),
      legacyBackendUnit('/x/app', '/x/bin/mesh-python', '7690', FRONT, String.raw`switch\"name`));
    running(fx, BACKEND);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(!present(fx, BACKEND) && !isRunning(fx, BACKEND) && isRunning(fx, FRONT));
  });

  test('a run preserves template-like text in recorded paths', () => {
    for (const [root, python] of [
      ['/x/mesh@PORT@', '/x/bin/mesh-python'],
      ['/x/app', '/x/bin/mesh@PORT@-python'],
    ]) {
      const {fx} = installedPair();
      enable(fx);
      fs.writeFileSync(path.join(fx.units, BACKEND), legacyBackendUnit(root, python));
      running(fx, BACKEND);
      const rerun = run(fx, installed(fx));
      assert.equal(rerun.status, 0, rerun.output);
      assert.ok(!present(fx, BACKEND) && !isRunning(fx, BACKEND) && isRunning(fx, FRONT));
    }
  });

  test('a run refuses noncanonical legacy systemd escaping before removing a unit', () => {
    for (const [root, opam] of [['/x/mesh%h', 'switch'], ['/x/app', 'switch%h'], ['/x/app', 'switch\\name']]) {
      const {fx} = installedPair();
      enable(fx);
      const backend = path.join(fx.units, BACKEND);
      const content = legacyBackendUnit(root, '/x/bin/mesh-python', '7690', FRONT, opam);
      fs.writeFileSync(backend, content);
      running(fx, BACKEND);
      const rerun = run(fx, installed(fx));
      assert.equal(rerun.status, 1, rerun.output);
      assert.match(rerun.stderr, /not the legacy backend unit this installer writes/);
      assert.equal(fs.readFileSync(backend, 'utf8'), content);
      assert.ok(isRunning(fx, BACKEND));
    }
  });

  // The token and cookie generation survive a current pair install rerun unchanged.
  test('a rerun keeps the pair, port, token and cookie generation', () => {
    const {fx} = installedPair({MESH_PORT: '7711'});
    const secrets = signedIn(fx);
    const rerun = run(fx, installed(fx));
    assert.equal(rerun.status, 0, rerun.output);
    assert.match(rerun.stdout, /pair mode: mesh-web/);
    assert.ok(present(fx, FRONT) && !present(fx, BACKEND) && !present(fx, WEB));
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.deepEqual(directive(unit(fx, FRONT), 'Environment').filter((e) => e.includes('MESH_PORT')), ['"MESH_PORT=7711"']);
    assert.ok(!present(fx, WEB));
    assert.deepEqual(signedIn(fx, false), secrets, 'the token and the cookie generation are untouched');
    const again = run(fx, installed(fx));
    assert.equal(again.status, 0, again.output);
    assert.match(again.stdout, /pair mode: mesh-web/);
  });

  test('an upgrade keeps the pair install', () => {
    const {fx} = installedPair();
    const secrets = signedIn(fx);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.match(upgrade.stdout, /pair mode: mesh-web/);
    assert.ok(present(fx, FRONT) && !present(fx, BACKEND) && isRunning(fx, FRONT) && !isRunning(fx, BACKEND) && !isRunning(fx, WEB));
    assert.deepEqual(signedIn(fx, false), secrets);
  });

  test('--upgrade --pair disable is refused without downloading', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade', '--pair', 'disable']);
    assert.equal(upgrade.status, 1, upgrade.output);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.ok(present(fx, FRONT) && isRunning(fx, FRONT));
    assert.doesNotMatch(upgrade.calls, /curl .*https:/);
  });

  test('a pair install whose mesh-web stops answering is refused without Python fallback', () => {
    const {fx} = installedPair();
    const secrets = signedIn(fx);
    const rerun = run(fx, installed(fx), [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(rerun.status, 1, rerun.output);
    assert.match(rerun.output, /no earlier release can be restored/);
    assert.ok(present(fx, FRONT) && !present(fx, BACKEND) && !isRunning(fx, WEB));
    assert.deepEqual(signedIn(fx, false), secrets);
  });

  test('--upgrade --pair disable is refused in pair mode before anything is downloaded', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const refused = run(fx, installed(fx), ['--upgrade', '--pair', 'disable']);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.stderr, /--upgrade --pair disable keeps a standalone install standalone/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.deepEqual(changes(refused.calls), []);
    assert.doesNotMatch(refused.calls, /curl .*https:/);
  });

  test('a rollback in pair mode restores the previous pair release', () => {
    const {fx} = installedPair();
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    assert.equal(run(fx, installed(fx), ['--upgrade']).status, 0);
    const back = run(fx, installed(fx), ['--rollback']);
    assert.equal(back.status, 0, back.output);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.ok(present(fx, FRONT) && !present(fx, BACKEND) && isRunning(fx, FRONT));
  });

  test('a pair health check failure leaves the existing pair unit unchanged', () => {
    const {fx} = installedPair();
    const done = run(fx, installed(fx), ['--pair', 'enable'], {FAKE_FRONT_DOWN: '1'});
    assert.equal(done.status, 1, done.output);
    assert.ok(present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(!isRunning(fx, WEB) && isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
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

  test('an old two-unit pair release cannot be rolled back to until pair mode is disabled', () => {
    const {fx} = installedPair();
    enable(fx);
    const legacyTemplate = path.join(fx.share, 'releases/v1.0.0/app/systemd/session-mesh-backend.service.in');
    fs.mkdirSync(path.dirname(legacyTemplate), {recursive: true});
    fs.writeFileSync(legacyTemplate, '[Service]\nExecStart=legacy server.py pair backend\n');
    fs.writeFileSync(path.join(fx.units, BACKEND), legacyBackendUnit('/x/app', '/x/bin/mesh-python'));
    running(fx, BACKEND);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.ok(!present(fx, BACKEND) && !isRunning(fx, BACKEND));
    assert.equal(current(fx), 'releases/v1.1.0');

    const rollback = run(fx, installed(fx), ['--rollback']);
    assert.equal(rollback.status, 1, rollback.output);
    assert.match(rollback.stderr, /release v1\.0\.0 uses the legacy pair backend, which this installer removes; switch to standalone first/);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, BACKEND));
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
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, BACKEND) && !isRunning(fx, WEB));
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
    assert.ok(isRunning(fx, FRONT) && !isRunning(fx, BACKEND) && !isRunning(fx, WEB));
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

  test('a drop-in of the pair unit that sets the environment refuses a rerun before any change', () => {
    const {fx} = installedPair();
    const dropins = path.join(fx.units, `${FRONT}.d`);
    fs.mkdirSync(dropins);
    fs.writeFileSync(path.join(dropins, 'port.conf'), '[Service]\nEnvironment=MESH_CONF_DIR=/elsewhere\n');
    const done = run(fx, installed(fx), ['--pair', 'enable']);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /session-mesh-web\.service is not the unit this installer writes/);
    assert.ok(present(fx, FRONT) && !present(fx, BACKEND));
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

  test('a legacy backend unit with a custom drop-in is refused before removal', () => {
    const {fx} = installedPair();
    enable(fx);
    fs.writeFileSync(path.join(fx.units, BACKEND), '[Service]\nExecStart=/custom/backend\n');
    const dropins = path.join(fx.units, `${BACKEND}.d`);
    fs.mkdirSync(dropins);
    fs.writeFileSync(path.join(dropins, 'custom.conf'), '[Service]\nExecStart=/custom/backend\n');
    const done = run(fx, installed(fx));
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /session-mesh-backend\.service is not the unit this installer writes/);
    assert.deepEqual(changes(done.calls), []);
    assert.ok(present(fx, BACKEND) && isRunning(fx, FRONT));
  });

  test('a custom regular backend unit without drop-ins is refused before any mutation', () => {
    const {fx} = installedPair();
    enable(fx);
    const backend = path.join(fx.units, BACKEND);
    const custom = '[Unit]\nDescription=personal service\n[Service]\nExecStart=/custom/backend\n';
    fs.writeFileSync(backend, custom);
    const done = run(fx, installed(fx));
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /session-mesh-backend\.service is not the legacy backend unit this installer writes/);
    assert.deepEqual(changes(done.calls), []);
    assert.equal(fs.readFileSync(backend, 'utf8'), custom);
    assert.ok(isRunning(fx, FRONT));
  });

  test('a legacy backend unit symlink is refused before removal', () => {
    const {fx} = installedPair();
    enable(fx);
    const backend = path.join(fx.units, BACKEND);
    const custom = path.join(fx.root, 'custom-backend.service');
    fs.writeFileSync(custom, '[Service]\nExecStart=/custom/backend\n');
    fs.symlinkSync(custom, backend);
    const done = run(fx, installed(fx));
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /session-mesh-backend\.service is not the unit this installer writes/);
    assert.deepEqual(changes(done.calls), []);
    assert.equal(fs.lstatSync(backend).isSymbolicLink(), true);
    assert.ok(isRunning(fx, FRONT));
  });

  test('a held store lock prevents a first pair install from starting mesh-web', async () => {
    await lockWait(false);
  });

  test('a held configured store lock prevents a first pair install from starting mesh-web', async () => {
    await lockWait(true);
  });

  async function lockWait(custom: boolean) {
    const fx = fixture({curl: FRONT_DOWN_CURL});
    publish(fx, 'v1.0.0');
    const conf = custom ? path.join(fx.root, 'conf') : path.join(fx.home, '.config/session-mesh');
    fs.mkdirSync(conf, {recursive: true, mode: 0o700});
    const lock = path.join(conf, 'session-requests.sqlite3.lock');
    // A stand-in for a server.py still stopping: it holds the lock for 2 s (util-linux flock(1)).
    const holder = spawn('flock', ['-x', lock, 'sh', '-c', 'echo held; sleep 2'], {stdio: ['ignore', 'pipe', 'inherit']});
    await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()));
    const started = Date.now();
    const done = run(fx, downloaded(fx, 'v1.0.0'), [], custom ? {MESH_CONF_DIR: conf} : {});
    assert.equal(done.status, 1, done.output);
    assert.match(done.output, /session-request store.*still held/);
    assert.ok(Date.now() - started >= 1000, 'the installer checked the held lock');
    assert.ok(!present(fx, FRONT) && !isRunning(fx, FRONT) && !isRunning(fx, BACKEND), done.output);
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
