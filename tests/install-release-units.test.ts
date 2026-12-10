// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The release install next to units it did not write: custom units stay untouched (and block
// --upgrade), units of a clone-based install are replaced after a notice, a source install takes
// over from a release install with --from-source, and the macOS jobs follow the same rules.
// The fixture is tests/install-release-lib.ts.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import {FAKES as MAC_FAKES} from './install-macos-lib.ts';
import {bundleTree, CURL, current, downloaded, escape, type Fixture, fixture, installed, publish, releases, run, running, setLatest,
  SOURCE, systemctl, unit, writeExecutable} from './install-release-lib.ts';
import {copyInstallerScripts} from './install-scripts.ts';
import {parsePlist} from './plist-lib.ts';

const PTY = 'session-mesh-pty.service';
const WEB = 'session-mesh.service';
const PAIR_WEB = 'session-mesh-web.service';
// Used only to represent a historical unit; these tests never launch the Python host.
const LEGACY_PTYHOST = 'ptyhost.py';
const changes = (calls: string) => systemctl(calls).filter((line) => !/daemon-reload|enable|status/.test(line));
const enabledState = (fx: Fixture, name: string) => {
  const file = path.join(fx.state, `enabled.${name}`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : 'disabled';
};
const enableUnit = (fx: Fixture, name: string, state: string) =>
  fs.writeFileSync(path.join(fx.state, `enabled.${name}`), `${state}\n`);

function writeUnit(fx: Fixture, name: string, text: string): string {
  fs.mkdirSync(path.dirname(path.join(fx.units, name)), {recursive: true});
  fs.writeFileSync(path.join(fx.units, name), text);
  return path.join(fx.units, name);
}

// A historical source install still needs its rollback runtime while a Python-free release moves
// its web service to mesh-web. Keep this fixture complete so the installer can validate rollback.
function legacyPythonInstall(fx: Fixture) {
  const root = path.join(fx.root, 'old-checkout');
  const python = path.join(root, 'bin/python3');
  fs.mkdirSync(path.dirname(python), {recursive: true});
  fs.writeFileSync(python, '#!/bin/sh\nexit 0\n', {mode: 0o700});
  fs.writeFileSync(path.join(root, 'server.py'), '# legacy web server\n');
  fs.writeFileSync(path.join(root, LEGACY_PTYHOST), '# legacy PTY host\n');
  const web = `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:"${python}" "${root}/server.py"\nEnvironment="MESH_PORT=7690"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`;
  const pty = `[Service]\nExecStart=:"${python}" "${root}/ptyhost.py"\n`;
  return {web, pty};
}

describe('units the installer did not write', () => {
  test('a custom PTY unit is preserved by an install, and --upgrade refuses without changing anything', () => {
    const fx = fixture();
    const custom = '[Service]\nExecStart=:"/opt/mesh-ptyhost"\n';
    writeUnit(fx, PTY, custom);
    running(fx, PTY);
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'));
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /session-mesh-pty\.service was not written by a release install: it is preserved/);
    assert.equal(unit(fx, PTY), custom);
    assert.ok(!changes(first.calls).some((line) => line.includes(PTY)));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 1);
    assert.match(upgrade.stderr, /session-mesh-pty\.service is not the unit a release install writes .*never replaces a PTY host it did not install.*Nothing was changed/);
    assert.equal(unit(fx, PTY), custom);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.deepEqual(changes(upgrade.calls), []);
    assert.doesNotMatch(upgrade.calls, /releases\/latest/, 'refused before asking GitHub');
  });

  test('a drop-in on the web unit makes --upgrade and --rollback refuse', () => {
    const fx = fixture();
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    writeUnit(fx, `${PAIR_WEB}.d/override.conf`, '[Service]\nNice=5\n');
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    for (const args of [['--upgrade'], ['--rollback']]) {
      const result = run(fx, installed(fx), args);
      assert.equal(result.status, 1, args.join(' '));
      assert.match(result.stderr, /session-mesh-web\.service is not the native pair unit this release writes \(its exact file, no drop-in/);
      assert.deepEqual(changes(result.calls), []);
    }
  });
  // A drop-in that sets the command or the environment wins over the unit the installer writes:
  // the service would keep running what it says while the installer reports the release running.
  for (const [name, text] of [[`${WEB}.d/override.conf`, '[Service]\nExecStart=\nExecStart=/opt/other/python /opt/other/server.py\n'],
    [`${WEB}.d/port.conf`, '[Service]\nEnvironment="MESH_PORT=7690"\n'], [`${PTY}.d/env.conf`, '[Service]\nEnvironment=SHELL=/bin/zsh\n'],
    [`${WEB}.d/my port.conf`, '[Service]\nEnvironment=MESH_PORT=7691\n'], [`${PTY}.d/unset.conf`, '[Service]\nUnsetEnvironment=MESH_BIN_DIR\n'],
    [`${WEB}.d/pass.conf`, '[Service]\nPassEnvironment=LANG\n'], [`${WEB}.d/other.conf`, '[Service]\nEnvironment=FOO_MESH_PORT=7692\n']]) {
    test(`a release install refuses before the units change when ${name} overrides the command or the environment`, () => {
      const fx = fixture();
      const legacy = legacyPythonInstall(fx);
      writeUnit(fx, WEB, legacy.web);
      writeUnit(fx, PTY, legacy.pty);
      const dropin = writeUnit(fx, name, text);
      const before = fs.readdirSync(fx.units, {recursive: true}).map(String).sort()
        .map((file) => [file, fs.statSync(path.join(fx.units, file)).isFile() ? fs.readFileSync(path.join(fx.units, file), 'utf8') : '']);
      publish(fx, 'v1.0.0');
      const result = run(fx, downloaded(fx, 'v1.0.0'));
      assert.equal(result.status, 1, result.output);
      if (name.startsWith(`${WEB}.d/`)) {
        assert.match(result.stderr, new RegExp(`(?:${escape(WEB)} has settings that pair mode does not read; review the migration and rerun with --migrate-dropins|${escape(dropin)}:2 uses an unsupported setting)`));
      } else {
        assert.match(result.stderr, new RegExp(`${escape(dropin)}, a drop-in of ${escape(name.split('.d/')[0])}, sets (ExecStart=|Environment=|UnsetEnvironment=|PassEnvironment=): it overrides .*remove the drop-in or move it aside .*daemon-reload, then rerun .*never edits or removes a drop-in`));
      }
      const after = fs.readdirSync(fx.units, {recursive: true}).map(String).sort()
        .map((file) => [file, fs.statSync(path.join(fx.units, file)).isFile() ? fs.readFileSync(path.join(fx.units, file), 'utf8') : '']);
      assert.deepEqual(after, before, 'no unit file or drop-in changed');
      assert.deepEqual(changes(result.calls), []);
      assert.ok(!fs.existsSync(path.join(fx.share, 'current')));
    });
  }
});

describe('moving a clone-based install to a release', () => {
  // A legacy checkout service is migratable only while its runtime is still available for rollback.
  // Give the fake unit a real Python executable and source files so this fixture reaches the
  // migration and rollback paths instead of exercising the installer's missing-runtime refusal.
  function legacyCheckoutUnits(fx: Fixture): {web: string; pty: string} {
    const root = path.join(fx.root, 'old-checkout');
    fs.mkdirSync(root, {recursive: true});
    const python = path.join(fx.fakes, 'python3');
    writeExecutable(python, 'exit 97');
    const server = path.join(root, 'server.py');
    const ptyhost = path.join(root, LEGACY_PTYHOST);
    fs.writeFileSync(server, '# legacy checkout web server\n');
    fs.writeFileSync(ptyhost, '# legacy checkout PTY host\n');
    return {
      web: `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:"${python}" "${server}"\nEnvironment="MESH_PORT=7691"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`,
      pty: `[Service]\nExecStart=:"${python}" "${ptyhost}"\n`,
    };
  }

  test('the units of a checkout are replaced after a notice; the running PTY host and the port stay', () => {
    const fx = fixture();
    const {web, pty} = legacyCheckoutUnits(fx);
    writeUnit(fx, WEB, web);
    writeUnit(fx, PTY, pty);
    running(fx, WEB);
    running(fx, PTY);
    publish(fx, 'v1.0.0');
    const result = run(fx, downloaded(fx, 'v1.0.0'));
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /session-mesh\.service runs the web server of a git checkout; the installer replaces it with the release's/);
    assert.match(result.output, /session-mesh-pty\.service runs the Python PTY host of a git checkout, which is gone\. The installer replaces the unit/);
    const share = escape(fx.share);
    assert.match(unit(fx, PAIR_WEB), new RegExp(`"${share}/current/bin/mesh-web"`));
    assert.match(unit(fx, PAIR_WEB), /MESH_PORT=7691/);
    assert.match(unit(fx, PTY), new RegExp(`^ExecStart=:"${share}/current/bin/mesh-ptyhost"$`, 'm'));
    assert.ok(!changes(result.calls).some((line) => line.includes(PTY)), 'the running PTY host is neither stopped nor restarted');
    assert.match(result.output, /mesh-ptyhost changed .*systemctl --user restart session-mesh-pty\.service/);
  });

  test('a release whose web server does not answer gives the checkout its units back, and its web server runs again', () => {
    const fx = fixture();
    const {web, pty} = legacyCheckoutUnits(fx);
    writeUnit(fx, WEB, web);
    writeUnit(fx, PTY, pty);
    running(fx, WEB);
    running(fx, PTY);
    publish(fx, 'v1.0.0');
    const result = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_ROOT: fx.share});
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /pair mode \(mesh-web\) was not kept: it did not answer on 127\.0\.0\.1:7691; the previously running standalone service was restored for rollback/);
    assert.match(result.stderr, /the previously running standalone service was restored for rollback/);
    assert.equal(unit(fx, WEB), web);
    assert.equal(unit(fx, PTY), pty);
    assert.ok(fs.existsSync(path.join(fx.state, WEB)), 'the previously running checkout service is restored');
    assert.ok(!fs.existsSync(path.join(fx.share, 'current')), 'current is removed');
    assert.ok(changes(result.calls).includes(`systemctl --user start ${PAIR_WEB}`), 'the release was started');
    assert.equal(changes(result.calls).filter((line) => line === `systemctl --user start ${WEB}`).length, 1,
      'the previously running checkout service was started after the release failed');
  });

  // The PTY host was not running: the release install started it, so going back stops it again.
  test('going back to a checkout without a PTY unit stops the host it started and removes the unit it created', () => {
    const fx = fixture();
    const {web} = legacyCheckoutUnits(fx);
    writeUnit(fx, WEB, web);
    running(fx, WEB);
    publish(fx, 'v1.0.0');
    const result = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_ROOT: fx.share});
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /previously running standalone service was restored for rollback; the PTY host it started is stopped and session-mesh-pty\.service, which it created, is removed \(logs:/);
    assert.equal(unit(fx, WEB), web);
    assert.ok(!fs.existsSync(path.join(fx.units, PTY)), 'the PTY unit it created is removed');
    assert.ok(!fs.existsSync(path.join(fx.state, PTY)), 'the PTY host it started is stopped');
    const pty = systemctl(result.calls).filter((line) => line.includes(PTY));
    assert.deepEqual(pty.filter((line) => !/enable/.test(line)), [`systemctl --user start ${PTY}`, `systemctl --user stop ${PTY}`,
      `systemctl --user disable ${PTY}`]);
  });

  test('going back to a checkout whose Python PTY host was stopped stops the native host it started and restores the unit', () => {
    const fx = fixture();
    const {web, pty} = legacyCheckoutUnits(fx);
    writeUnit(fx, WEB, web);
    writeUnit(fx, PTY, pty);
    running(fx, WEB);
    publish(fx, 'v1.0.0');
    const result = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_ROOT: fx.share});
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /previously running standalone service was restored for rollback; the PTY host it started is stopped, as it was before \(logs:/);
    assert.equal(unit(fx, WEB), web);
    assert.equal(unit(fx, PTY), pty);
    assert.ok(!fs.existsSync(path.join(fx.state, PTY)), 'the PTY host it started is stopped');
    assert.deepEqual(changes(result.calls).filter((line) => line.includes(PTY)), [`systemctl --user start ${PTY}`, `systemctl --user stop ${PTY}`,
      `systemctl --user disable ${PTY}`]);
  });

  test('going back to a checkout restores a disabled PTY unit without starting it', () => {
    const fx = fixture();
    const {web, pty} = legacyCheckoutUnits(fx);
    writeUnit(fx, WEB, web);
    writeUnit(fx, PTY, pty);
    running(fx, WEB);
    publish(fx, 'v1.0.0');
    const result = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_ROOT: fx.share});
    assert.equal(result.status, 1, result.output);
    assert.equal(unit(fx, PTY), pty);
    assert.equal(enabledState(fx, PTY), 'disabled');
    assert.ok(!fs.existsSync(path.join(fx.state, PTY)), 'the stopped PTY host stays stopped');
  });

  test('going back to a checkout preserves a running but disabled PTY host', () => {
    const fx = fixture();
    const {web, pty} = legacyCheckoutUnits(fx);
    writeUnit(fx, WEB, web);
    writeUnit(fx, PTY, pty);
    running(fx, WEB);
    running(fx, PTY);
    publish(fx, 'v1.0.0');
    const result = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_ROOT: fx.share});
    assert.equal(result.status, 1, result.output);
    assert.equal(unit(fx, PTY), pty);
    assert.equal(enabledState(fx, PTY), 'disabled');
    assert.ok(fs.existsSync(path.join(fx.state, PTY)), 'the already running PTY host keeps running');
    assert.deepEqual(changes(result.calls).filter((line) => line.includes(PTY)), [`systemctl --user disable ${PTY}`],
      'the running PTY host is left running while its disabled state is restored');
  });

  test('going back to a checkout restores runtime-only PTY enablement without starting it', () => {
    const fx = fixture();
    const {web, pty} = legacyCheckoutUnits(fx);
    writeUnit(fx, WEB, web);
    writeUnit(fx, PTY, pty);
    running(fx, WEB);
    enableUnit(fx, PTY, 'enabled-runtime');
    publish(fx, 'v1.0.0');
    const result = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_ROOT: fx.share});
    assert.equal(result.status, 1, result.output);
    assert.equal(unit(fx, PTY), pty);
    assert.equal(enabledState(fx, PTY), 'enabled-runtime');
    assert.ok(!fs.existsSync(path.join(fx.state, `persistent.${PTY}`)), 'runtime-only enablement has no persistent link');
    assert.ok(!fs.existsSync(path.join(fx.state, PTY)), 'the stopped PTY host stays stopped');
  });
});

// A git checkout of this repository: the source installer, with mesh-ptyhost on PATH.
function checkout(fx: Fixture): string {
  const dir = path.join(fx.root, 'clone');
  fs.mkdirSync(path.join(dir, 'bin'), {recursive: true});
  fs.copyFileSync(path.join(SOURCE, 'install.sh'), path.join(dir, 'install.sh'));
  copyInstallerScripts(SOURCE, dir);
  fs.cpSync(path.join(SOURCE, 'systemd'), path.join(dir, 'systemd'), {recursive: true});
  for (const cmd of ['mesh-attach', 'mesh-rename']) fs.writeFileSync(path.join(dir, 'bin', cmd), '');
  writeExecutable(path.join(fx.fakes, 'mesh-ptyhost'), 'exit 97');
  writeExecutable(path.join(fx.fakes, 'mesh-web'), 'exit 97');
  return path.join(dir, 'install.sh');
}

describe('source installs', () => {
  test('--from-source after a release install removes current, keeps the releases and runs the clone', () => {
    const fx = fixture();
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    running(fx, PTY);
    const source = checkout(fx);
    const refused = run(fx, source);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /this account runs a release install .*To run this checkout or bundle instead, rerun with --from-source/);
    const result = run(fx, source, ['--from-source']);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /The installer now removes the link .*current \(the releases stay in/);
    assert.ok(!fs.existsSync(path.join(fx.share, 'current')));
    assert.deepEqual(releases(fx), ['v1.0.0']);
    assert.match(unit(fx, PAIR_WEB), new RegExp(`"${escape(fx.fakes)}/mesh-web"`));
    assert.match(unit(fx, PTY), new RegExp(`^ExecStart=:"${escape(fx.fakes)}/mesh-ptyhost"$`, 'm'));
    assert.ok(!changes(result.calls).some((line) => line.includes(PTY)), 'the running PTY host is not restarted');
    assert.match(result.output, /session-mesh-pty\.service now runs .*restarting it ends every mesh session/);
    // mesh-attach is the native program of the opam switch, which this checkout lacks: the link to
    // the release that is gone is removed, and the warning says how to build it.
    assert.ok(!fs.existsSync(path.join(fx.home, '.local/bin/mesh-attach')));
    assert.match(result.output, /mesh-attach is not installed: the native program mesh-attach is missing from the opam switch/);
  });

  test('--from-source whose web server does not answer gives the release its link and units back', () => {
    const fx = fixture();
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    running(fx, PTY);
    const web = unit(fx, PAIR_WEB);
    const pty = unit(fx, PTY);
    const source = checkout(fx);
    const result = run(fx, source, ['--from-source'], {FAKE_BAD_ROOT: path.dirname(source)});
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /was not kept: its web server did not answer .* runs again/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.equal(unit(fx, PAIR_WEB), web);
    assert.equal(unit(fx, PTY), pty);
    assert.ok(changes(result.calls).some((line) => line === `systemctl --user start ${PAIR_WEB}`),
      'the previous release pair starts again');
  });

  test('--upgrade in a checkout refuses and says git pull', () => {
    const fx = fixture();
    const result = run(fx, checkout(fx), ['--upgrade']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /this is a source install \(a git clone\): to upgrade it, run git pull, then \.\/install\.sh/);
    assert.doesNotMatch(result.calls, /systemctl|curl/);
  });

  test('the unstamped install.sh inside an installed release refuses and names the release installer', () => {
    const fx = fixture();
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    const result = run(fx, path.join(fx.share, 'releases/v1.0.0/app/install.sh'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /this is the code of an installed release; run the release's installer instead/);
  });
});

describe('the release contract', () => {
  test('install.sh holds the empty stamp block exactly once', () => {
    const text = fs.readFileSync(path.join(SOURCE, 'install.sh'), 'utf8');
    const block = "# @release-stamp-begin\nMESH_RELEASE_TAG=''\nMESH_RELEASE_SUMS=''\n# @release-stamp-end\n";
    assert.equal(text.split(block).length, 2);
  });
});

describe('macOS release install (launchd agents)', () => {
  const uid = process.getuid!();
  function macFixture(): Fixture {
    const fx = fixture({...MAC_FAKES, curl: CURL});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    return fx;
  }
  const job = (fx: Fixture, label: string) =>
    parsePlist(fs.readFileSync(path.join(fx.home, 'Library/LaunchAgents', `${label}.plist`), 'utf8')) as {ProgramArguments: string[]; EnvironmentVariables: Record<string, string>};

  test('the jobs run from current/, and an upgrade reloads the web job only', () => {
    const fx = macFixture();
    publish(fx, 'v1.0.0');
    const first = run(fx, downloaded(fx, 'v1.0.0'));
    assert.equal(first.status, 0, first.output);
    assert.match(first.calls, /curl .*\/v1\.0\.0\/mesh-macos-arm64\.tar\.gz/);
    assert.equal(job(fx, 'io.session-mesh.pty').ProgramArguments[0], `${fx.share}/current/bin/mesh-ptyhost`);
    assert.deepEqual(job(fx, 'io.session-mesh.front').ProgramArguments, [`${fx.share}/current/bin/mesh-web`, `${fx.share}/current/app/static`]);
    assert.equal(fs.readlinkSync(path.join(fx.home, '.local/bin/mesh-attach')), `${fx.share}/current/bin/mesh-attach`);
    assert.ok(job(fx, 'io.session-mesh.front').EnvironmentVariables.PATH.startsWith(`${fx.share}/current/bin:`));
    assert.equal(job(fx, 'io.session-mesh.front').EnvironmentVariables.MESH_OPAM_SWITCH, undefined);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    const launchd = upgrade.calls.split('\n').filter((line) => /^launchctl (bootout|bootstrap|kickstart)/.test(line));
    assert.ok(launchd.includes(`launchctl bootout gui/${uid}/io.session-mesh.front`), launchd.join('\n'));
    assert.ok(!launchd.some((line) => line.includes('io.session-mesh.pty')), launchd.join('\n'));
    assert.match(upgrade.output, new RegExp(`mesh-ptyhost changed \\(v1\\.0\\.0 -> v1\\.1\\.0\\).*launchctl kickstart -k gui/${uid}/io\\.session-mesh\\.pty`));
    const back = run(fx, installed(fx), ['--rollback']);
    assert.equal(back.status, 0, back.output);
    assert.equal(current(fx), 'releases/v1.0.0');
  });

  // The web job of a checkout: a release's, its program moved to a checkout, with no release left.
  test('a first release whose web server does not answer restores the checkout\'s web job and reloads it', () => {
    const fx = macFixture();
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    const plist = path.join(fx.home, 'Library/LaunchAgents/io.session-mesh.front.plist');
    const checkoutJob = fs.readFileSync(plist, 'utf8').replace(`${fx.share}/current/bin/mesh-web`, '/old/checkout/mesh-web');
    fs.writeFileSync(plist, checkoutJob);
    fs.unlinkSync(path.join(fx.share, 'current'));
    fs.rmSync(path.join(fx.share, 'releases'), {recursive: true});
    publish(fx, 'v1.1.0');
    const result = run(fx, downloaded(fx, 'v1.1.0'), [], {FAKE_BAD_TAG: 'v1.1.0'});
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /the web server does not answer with v1\.1\.0: going back to the installation it replaced/);
    assert.match(result.stderr, /v1\.1\.0 was not kept: .* runs again/);
    assert.equal(fs.readFileSync(plist, 'utf8').trimEnd(), checkoutJob.trimEnd());
    assert.ok(!fs.existsSync(path.join(fx.share, 'current')));
    const loads = result.calls.split('\n').filter((line) => line.startsWith(`launchctl bootstrap gui/${uid} `) && line.includes('io.session-mesh.front'));
    assert.equal(loads.length, 2, 'loaded with the release, then with the restored plist');
  });

  test('a PTY job the release did not write blocks --upgrade', () => {
    const fx = macFixture();
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    const plist = path.join(fx.home, 'Library/LaunchAgents/io.session-mesh.pty.plist');
    fs.writeFileSync(plist, fs.readFileSync(plist, 'utf8').replace(`${fx.share}/current/bin/mesh-ptyhost`, '/opt/mesh-ptyhost'));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const result = run(fx, installed(fx), ['--upgrade']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /io\.session-mesh\.pty\.plist does not run the release's PTY host/);
    assert.equal(current(fx), 'releases/v1.0.0');
  });

  // A checkout's web job and no loaded PTY job (none at all, or a plist of another host that is not
  // loaded): a first release that does not answer unloads the PTY job it loaded.
  for (const [label, ptyJob] of [['without a PTY job', 'none'], ['with an unloaded PTY job', 'unloaded']] as const) {
    test(`a first release that does not answer, ${label}, leaves the PTY job as it was`, () => {
      const fx = macFixture();
      publish(fx, 'v1.0.0');
      assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
      const agents = path.join(fx.home, 'Library/LaunchAgents');
      const web = path.join(agents, 'io.session-mesh.front.plist');
      fs.writeFileSync(web, fs.readFileSync(web, 'utf8').replace(`${fx.share}/current/bin/mesh-web`, '/old/checkout/mesh-web'));
      const ptyPlist = path.join(agents, 'io.session-mesh.pty.plist');
      const other = fs.readFileSync(ptyPlist, 'utf8').replace(`${fx.share}/current/bin/mesh-ptyhost`, '/opt/mesh-ptyhost');
      if (ptyJob === 'none') fs.rmSync(ptyPlist); else fs.writeFileSync(ptyPlist, other);
      fs.rmSync(path.join(fx.state, `gui_${uid}_io.session-mesh.pty`));
      fs.unlinkSync(path.join(fx.share, 'current'));
      fs.rmSync(path.join(fx.share, 'releases'), {recursive: true});
      publish(fx, 'v1.1.0');
      const result = run(fx, downloaded(fx, 'v1.1.0'), [], {FAKE_BAD_TAG: 'v1.1.0'});
      assert.equal(result.status, 1, result.output);
      const undone = ptyJob === 'none' ? `the PTY job it created is unloaded and ${escape(ptyPlist)} removed` : 'the PTY job it loaded is unloaded, as it was before';
      assert.match(result.stderr, new RegExp(`v1\\.1\\.0 was not kept: .* runs again; ${undone} \\(logs:`));
      assert.ok(result.calls.includes(`launchctl bootstrap gui/${uid} ${ptyPlist}`), 'the release loaded the PTY job');
      assert.ok(!fs.existsSync(path.join(fx.state, `gui_${uid}_io.session-mesh.pty`)), 'the PTY job is unloaded again');
      if (ptyJob === 'none') assert.ok(!fs.existsSync(ptyPlist), 'the PTY plist it created is removed');
      else assert.equal(fs.readFileSync(ptyPlist, 'utf8'), other);
    });
  }
});

describe('native commands in a release install', () => {
  test('the running release exposes its board MCP and event commands through current/', () => {
    const fx = fixture();
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    for (const name of ['mesh-board-mcp', 'mesh-event']) {
      assert.ok(fs.statSync(path.join(fx.share, 'current/bin', name)).mode & 0o111, `${name} is executable`);
    }
  });

  test('an extracted bundle carries its own native board MCP and event commands', () => {
    const fx = fixture();
    const bundle = bundleTree(path.join(fx.root, 'mesh-linux-x86_64'), 'extracted');
    for (const name of ['mesh-board-mcp', 'mesh-event']) {
      assert.ok(fs.statSync(path.join(bundle, 'bin', name)).mode & 0o111, `${name} is executable`);
    }
  });
});

// systemd's DropInPaths separates the drop-ins with a space and does not quote a path that holds one.
describe('the drop-in paths systemd reports', () => {
  test('a path with spaces stays one drop-in, wherever it is', () => {
    const fx = fixture();
    const dir = path.join(fx.root, 'etc systemd', 'session-mesh.service.d');
    fs.mkdirSync(dir, {recursive: true});
    const files = [path.join(dir, 'my  port.conf'), path.join(dir, 'b.conf')];
    for (const file of files) fs.writeFileSync(file, '[Service]\n');
    const units = path.join(SOURCE, 'scripts/install-linux-units.sh');
    // eval rather than `source <(...)`, which the bash 3.2 of macOS reads as empty.
    const result = spawnSync('/bin/bash', ['-c', 'eval "$(sed -n "/^dropin_files()/,/^}/p" "$1")"; dropin_files "$2"; printf "%s\\n" "${DROPIN_FILES[@]}"',
      '_', units, `${files.join(' ')} /gone/x.conf`], {encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), [...files, '/gone/x.conf']);
  });
});
