// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// install.sh --pair on macOS (scripts/install-macos-pair.sh): mesh-web in front of server.py as
// two launchd agents, and back to server.py alone. The fakes standing in for macOS (launchctl,
// plutil, ...) are described in tests/install-macos-lib.ts; nothing reaches a real launchd.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import {FAKES, SOURCE, UID, WEB, defaultRuntime, fixture, install, loaded, plist, plistFile, readJob, writeExecutable} from './install-macos-lib.ts';
import {CURL as RELEASE_CURL, current, downloaded, fixture as releaseFixture, installed as releaseInstaller, publish, run, setLatest}
  from './install-release-lib.ts';

const BACKEND = 'io.session-mesh.backend';
const FRONT = 'io.session-mesh.front';
const GUI = `gui/${UID}`;
// FAKE_FRONT_DOWN=1: the web port does not answer while the front job is loaded; FAKE_WEB_DOWN=1: it never answers.
const CURL = `if [[ -n \${FAKE_WEB_DOWN:-} && $* == *127.0.0.1* ]]; then exit 7; fi
if [[ -n \${FAKE_FRONT_DOWN:-} && $* == *127.0.0.1* ]]; then
  for job in "$FAKE_STATE"/*_${FRONT}; do [[ -e $job ]] && exit 7; done
fi
${FAKES.curl}`;

type Fx = ReturnType<typeof fixture>;
// The launchctl calls that load or unload a job, in order.
const jobs = (calls: string) => calls.split('\n').filter((line) => /^launchctl (bootstrap|bootout) /.test(line))
  .map((line) => line.replace(/ '?\/.*\/([^/]+)\.plist'?$/, ' $1'));

// A first install in standalone mode (--pair disable), with or without mesh-web in the switch.
function installed(opts: {meshWeb?: boolean} = {}): Fx {
  const fx = fixture({fakes: {...FAKES, curl: CURL}});
  if (opts.meshWeb ?? true) writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
  const first = install(fx, ['--pair', 'disable']);
  assert.equal(first.status, 0, first.output);
  return fx;
}

function pair(fx: Fx, action: string, env: Record<string, string> = {}) {
  return install(fx, ['--pair', action], env);
}
const present = (fx: Fx, label: string) => fs.existsSync(plistFile(fx, label));

describe('install.sh --pair (macOS): mesh-web in front of server.py', () => {
  test('a port with leading zeroes is refused before starting a pair', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const done = install(fx, [], {MESH_PORT: '007690'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /MESH_PORT must be a port number/);
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(!loaded(fx, GUI, FRONT) && !loaded(fx, GUI, BACKEND));
  });
  test('a first install runs the pair: the backend and mesh-web loaded, no web job', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const first = install(fx);
    assert.equal(first.status, 0, first.output);
    assert.ok(!present(fx, WEB) && present(fx, BACKEND) && present(fx, FRONT));
    assert.ok(loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
    assert.match(first.stdout, /pair mode: mesh-web/);
  });

  test('a fresh install waits for the correct backend socket before loading the front', () => {
    const strictCurl = `if [[ $* == *--unix-socket*web-*.sock* ]]; then
  expected="$MESH_RUNTIME_DIR/session-mesh/web-7690.sock"
  found=; while (($#)); do if [[ $1 == --unix-socket ]]; then found=$2; break; fi; shift; done
  [[ $found == "$expected" ]] || exit 7
  count=0; [[ ! -f $FAKE_STATE/probes ]] || read -r count < "$FAKE_STATE/probes"
  count=$((count+1)); printf '%s\\n' "$count" > "$FAKE_STATE/probes"
  ((count > 2)) && exit 0 || exit 7
fi
${CURL}`;
    const fx = fixture({fakes: {...FAKES, curl: strictCurl}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const runtime = path.join(fx.root, 'runtime');
    const first = install(fx, [], {MESH_RUNTIME_DIR: runtime});
    assert.equal(first.status, 0, first.output);
    const calls = first.calls.split('\n');
    const backend = calls.findIndex((line) => line.startsWith(`launchctl bootstrap ${GUI} `) && line.includes(`${BACKEND}.plist`));
    const front = calls.findIndex((line) => line.startsWith(`launchctl bootstrap ${GUI} `) && line.includes(`${FRONT}.plist`));
    const probes = calls.slice(backend + 1, front).filter((line) => line.startsWith('curl ') && line.includes('--unix-socket'));
    assert.equal(probes.length, 3);
    for (const probe of probes) assert.ok(probe.includes(`${runtime}/session-mesh/web-7690.sock`), probe);
    assert.ok(loaded(fx, GUI, FRONT) && loaded(fx, GUI, BACKEND));
  });

  test('a fresh install falls back without loading the front if the backend never answers', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const first = install(fx, [], {FAKE_BACKEND_DOWN: '1'});
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /this first install runs standalone mode/);
    assert.ok(loaded(fx, GUI, WEB));
    assert.ok(!jobs(first.calls).includes(`launchctl bootstrap ${GUI} ${FRONT}`));
    assert.equal(first.calls.split('\n').filter((line) => line.startsWith('curl ') && line.includes('--unix-socket')).length, 20);
  });

  test('a first install without mesh-web, or whose pair does not answer, runs standalone with a warning', () => {
    const missing = fixture({fakes: {...FAKES, curl: CURL}});
    const first = install(missing, [], {PATH: missing.fakes});
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /pair mode needs mesh-web.*this first install runs standalone mode/);
    assert.ok(present(missing, WEB) && !present(missing, BACKEND) && !present(missing, FRONT));
    const down = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(down.switchBin, 'mesh-web'), 'exit 97');
    const fell = install(down, [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(fell.status, 0, fell.output);
    assert.match(fell.output, /did not answer.*this first install runs standalone mode/);
    assert.ok(present(down, WEB) && !present(down, BACKEND) && !present(down, FRONT));
    assert.ok(loaded(down, GUI, WEB) && !loaded(down, GUI, FRONT));
  });

  test('a first install whose pair and then standalone mode do not answer is refused: nothing to go back to, not kept', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const first = install(fx, [], {FAKE_WEB_DOWN: '1'});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /installer: pair mode \(mesh-web in front of server\.py\) was not kept: it did not answer on 127\.0\.0\.1:\d+, neither does standalone mode \(server\.py alone\), and there is no earlier installation to go back to \(logs: /);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
  });

  test('a first install with --pair disable stays standalone, and --pair status says so without changing anything', () => {
    const fx = installed();
    assert.ok(present(fx, WEB) && !present(fx, BACKEND) && !present(fx, FRONT));
    const status = pair(fx, 'status');
    assert.equal(status.status, 0, status.output);
    assert.match(status.stdout, /runs in standalone mode/);
    assert.match(status.stdout, new RegExp(`${FRONT}: not installed`));
    assert.deepEqual(jobs(status.calls), []);
  });

  test('--pair enable replaces the web job with the backend and mesh-web, loaded in that order', () => {
    const fx = installed();
    const done = pair(fx, 'enable');
    assert.equal(done.status, 0, done.output);
    const backend = plist(fx, BACKEND);
    assert.deepEqual(backend.ProgramArguments, [path.join(fx.fakes, 'python3'), path.join(fx.checkout, 'server.py')]);
    assert.equal(backend.EnvironmentVariables.MESH_FRONT, '1');
    assert.equal(backend.EnvironmentVariables.MESH_FRONT_OWNS_STATE, '1');
    assert.equal(backend.EnvironmentVariables.MESH_PORT, '7690');
    const front = plist(fx, FRONT);
    assert.deepEqual(front.ProgramArguments, [path.join(fx.switchBin, 'mesh-web'), path.join(fx.checkout, 'static')]);
    assert.equal(front.EnvironmentVariables.MESH_PORT, '7690');
    assert.equal(front.EnvironmentVariables.MESH_FRONT, undefined);
    assert.ok((front.ExitTimeOut as number) > 10, 'mesh-web stops within 10 s: launchd must wait longer');
    for (const job of [front, backend]) {
      assert.equal(job.EnvironmentVariables.MESH_RUNTIME_DIR, defaultRuntime(fx));
      assert.deepEqual(job.KeepAlive, {SuccessfulExit: false});
      assert.equal(job.ThrottleInterval, 30);
    }
    assert.ok(!present(fx, WEB), 'the web job would be loaded beside the pair at the next login');
    assert.deepEqual(jobs(done.calls), [`launchctl bootout ${GUI}/${WEB}`, `launchctl bootstrap ${GUI} ${BACKEND}`,
      `launchctl bootstrap ${GUI} ${FRONT}`]);
    assert.ok(loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
    assert.match(done.stdout, /pair mode: mesh-web/);
    const status = pair(fx, 'status');
    assert.match(status.stdout, /runs in pair mode/);
    assert.match(status.stdout, new RegExp(`${WEB}: not installed`));
  });

  // A standalone install moves to the pair on its next run without --pair, on the same port and
  // configuration directory: the token and cookie generation stay the same file with the same bytes.
  test('a rerun of a standalone install moves it to the pair, with its port, token and cookie generation', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    assert.equal(install(fx, ['--pair', 'disable'], {MESH_PORT: '7712'}).status, 0);
    const conf = path.join(fx.home, '.config/session-mesh');
    fs.mkdirSync(conf, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(conf, 'token'), 't'.repeat(32) + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(conf, 'cookie-generation'), '2\n', {mode: 0o600});
    const kept = () => ['token', 'cookie-generation'].map((name) => {
      const file = path.join(conf, name);
      return [fs.readFileSync(file, 'utf8'), fs.statSync(file).ino];
    });
    const before = kept();
    const rerun = install(fx);
    assert.equal(rerun.status, 0, rerun.output);
    assert.match(rerun.stdout, /moved from standalone mode to pair mode/);
    assert.ok(!present(fx, WEB) && present(fx, BACKEND) && present(fx, FRONT));
    assert.ok(loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
    assert.deepEqual(jobs(rerun.calls), [`launchctl bootout ${GUI}/${WEB}`, `launchctl bootstrap ${GUI} ${BACKEND}`,
      `launchctl bootstrap ${GUI} ${FRONT}`]);
    for (const label of [BACKEND, FRONT]) {
      assert.equal(plist(fx, label).EnvironmentVariables.MESH_PORT, '7712', label);
      assert.equal(plist(fx, label).EnvironmentVariables.MESH_RUNTIME_DIR, defaultRuntime(fx), label);
    }
    assert.deepEqual(kept(), before);
  });

  test('a migration whose pair does not answer keeps the web job, with a warning, and succeeds', () => {
    const fx = installed();
    const rerun = install(fx, [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(rerun.status, 0, rerun.output);
    assert.match(rerun.output, /did not answer.*this install keeps standalone mode/);
    assert.ok(present(fx, WEB) && !present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(loaded(fx, GUI, WEB) && !loaded(fx, GUI, FRONT));
  });

  test('--pair enable is idempotent and a rerun keeps the pair', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const files = [BACKEND, FRONT].map((label) => fs.readFileSync(plistFile(fx, label), 'utf8'));
    const again = pair(fx, 'enable');
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(jobs(again.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootout ${GUI}/${BACKEND}`,
      `launchctl bootstrap ${GUI} ${BACKEND}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
    assert.deepEqual([BACKEND, FRONT].map((label) => fs.readFileSync(plistFile(fx, label), 'utf8')), files);
    const rerun = install(fx);
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(present(fx, FRONT) && !present(fx, WEB) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
  });

  test('--pair disable unloads mesh-web before the backend and loads the web job again; it is idempotent', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const done = pair(fx, 'disable');
    assert.equal(done.status, 0, done.output);
    assert.deepEqual(jobs(done.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootout ${GUI}/${BACKEND}`,
      `launchctl bootstrap ${GUI} ${WEB}`]);
    assert.ok(present(fx, WEB) && !present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(loaded(fx, GUI, WEB) && !loaded(fx, GUI, FRONT) && !loaded(fx, GUI, BACKEND));
    assert.equal(plist(fx, WEB).EnvironmentVariables.MESH_FRONT, undefined);
    const again = pair(fx, 'disable');
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(jobs(again.calls), [`launchctl bootout ${GUI}/${WEB}`, `launchctl bootstrap ${GUI} ${WEB}`]);
  });

  test('a pair that does not answer goes back to the web job', () => {
    const fx = installed();
    const done = pair(fx, 'enable', {FAKE_FRONT_DOWN: '1'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /pair mode \(mesh-web in front of server\.py\) was not kept/);
    assert.deepEqual(jobs(done.calls).slice(-3), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootout ${GUI}/${BACKEND}`,
      `launchctl bootstrap ${GUI} ${WEB}`]);
    assert.ok(present(fx, WEB) && !present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(loaded(fx, GUI, WEB) && !loaded(fx, GUI, FRONT));
  });

  test('a front job that fails to bootstrap goes back to the web job', () => {
    const fx = installed();
    const done = pair(fx, 'enable', {FAKE_BOOTSTRAP_FAIL: FRONT});
    assert.equal(done.status, 1, done.output);
    assert.ok(present(fx, WEB) && !present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(loaded(fx, GUI, WEB) && !loaded(fx, GUI, BACKEND) && !loaded(fx, GUI, FRONT));
  });

  test('a healthy front with an unavailable backend goes back to the web job', () => {
    const fx = installed();
    const done = pair(fx, 'enable', {FAKE_BACKEND_DOWN: '1'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /pair mode .* was not kept/);
    assert.match(done.calls, /--unix-socket .*web-\d+\.sock http:\/\/localhost\//);
    assert.ok(present(fx, WEB) && !present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(loaded(fx, GUI, WEB) && !loaded(fx, GUI, BACKEND) && !loaded(fx, GUI, FRONT));
  });

  test('automatic pair falls back if its backend is unavailable', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const done = install(fx, [], {FAKE_BACKEND_DOWN: '1'});
    assert.equal(done.status, 0, done.output);
    assert.match(done.output, /this first install runs standalone mode/);
    assert.ok(present(fx, WEB) && !present(fx, BACKEND) && !present(fx, FRONT));
    assert.ok(loaded(fx, GUI, WEB));
  });

  test('--pair enable without mesh-web is refused before any change', () => {
    const fx = installed({meshWeb: false});
    const before = fs.readFileSync(plistFile(fx, WEB), 'utf8');
    const done = pair(fx, 'enable', {PATH: fx.fakes});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /pair mode needs mesh-web.*nothing was changed/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.readFileSync(plistFile(fx, WEB), 'utf8'), before);
    assert.ok(!present(fx, FRONT) && loaded(fx, GUI, WEB));
  });

  test('--uninstall in pair mode unloads mesh-web, then the backend, and removes their agents', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const done = install(fx, ['--uninstall']);
    assert.equal(done.status, 0, done.output);
    assert.deepEqual(jobs(done.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootout ${GUI}/${BACKEND}`]);
    assert.ok(!present(fx, WEB) && !present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(!loaded(fx, GUI, FRONT) && !loaded(fx, GUI, BACKEND));
  });

  test('pair mode is refused for boot-time daemons', () => {
    const fx = installed();
    for (const file of fs.readdirSync(path.join(fx.home, 'Library/LaunchAgents'))) {
      fs.renameSync(path.join(fx.home, 'Library/LaunchAgents', file), path.join(fx.daemons, file));
    }
    const done = pair(fx, 'enable');
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /pair mode is available for launchd agents only/);
    assert.deepEqual(jobs(done.calls), []);
  });

  test('a release install in standalone mode moves to the pair on --upgrade, and stays standalone with --pair disable', () => {
    for (const disable of [false, true]) {
      const fx = releaseFixture({...FAKES, curl: RELEASE_CURL});
      writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
      fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
      publish(fx, 'v1.0.0');
      assert.equal(run(fx, downloaded(fx, 'v1.0.0'), ['--pair', 'disable']).status, 0);
      const agents = path.join(fx.home, 'Library/LaunchAgents');
      assert.ok(fs.existsSync(path.join(agents, `${WEB}.plist`)));
      publish(fx, 'v1.1.0');
      setLatest(fx, 'v1.1.0');
      const upgrade = run(fx, releaseInstaller(fx), disable ? ['--upgrade', '--pair', 'disable'] : ['--upgrade']);
      assert.equal(upgrade.status, 0, upgrade.output);
      assert.equal(current(fx), 'releases/v1.1.0');
      assert.equal(fs.existsSync(path.join(agents, `${WEB}.plist`)), disable);
      assert.equal(fs.existsSync(path.join(agents, `${FRONT}.plist`)), !disable);
      if (!disable) assert.match(upgrade.stdout, /moved from standalone mode to pair mode/);
    }
  });

  test('a release install in pair mode: --upgrade and --rollback reload the pair from current/', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_CURL});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    const enabled = run(fx, releaseInstaller(fx), ['--pair', 'enable']);
    assert.equal(enabled.status, 0, enabled.output);
    const agents = path.join(fx.home, 'Library/LaunchAgents');
    const share = `${fx.share}/current`;
    assert.deepEqual(readJob(path.join(agents, `${FRONT}.plist`)).ProgramArguments, [`${share}/bin/mesh-web`, `${share}/app/static`]);
    assert.deepEqual(readJob(path.join(agents, `${BACKEND}.plist`)).ProgramArguments, [`${share}/bin/mesh-python`, `${share}/app/server.py`]);
    assert.ok(!fs.existsSync(path.join(agents, `${WEB}.plist`)));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, releaseInstaller(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.deepEqual(jobs(upgrade.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootout ${GUI}/${BACKEND}`,
      `launchctl bootstrap ${GUI} ${BACKEND}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
    assert.ok(!fs.existsSync(path.join(agents, `${WEB}.plist`)));
    const back = run(fx, releaseInstaller(fx), ['--rollback']);
    assert.equal(back.status, 0, back.output);
    const runtime = path.join(fx.root, 'runtime');
    assert.equal(readJob(path.join(agents, 'io.session-mesh.pty.plist')).EnvironmentVariables.MESH_RUNTIME_DIR, runtime);
    assert.ok(back.calls.includes(`--unix-socket ${runtime}/session-mesh/web-7690.sock`), back.calls);
    assert.doesNotMatch(back.output, /RUNTIME_DIR: unbound variable/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.deepEqual(jobs(back.calls).slice(-2), [`launchctl bootstrap ${GUI} ${BACKEND}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
    const loadedJob = (label: string) => fs.existsSync(path.join(fx.state, `${GUI}/${label}`.replaceAll('/', '_')));
    assert.ok(loadedJob(FRONT) && loadedJob(BACKEND) && !loadedJob(WEB));
  });
});
