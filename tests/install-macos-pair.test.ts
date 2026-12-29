// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// install.sh --pair on macOS (scripts/install-macos-pair.sh): mesh-web alone on the web port as a
// launchd agent (the backend agent of an earlier pair removed), and back to server.py alone. The fakes standing in for macOS (launchctl,
// plutil, ...) are described in tests/install-macos-lib.ts; nothing reaches a real launchd.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import {FAKES, LAUNCHCTL, SOURCE, UID, WEB, defaultRuntime, fixture, install, loaded, plist, plistFile, readJob, stateFile, writeExecutable} from './install-macos-lib.ts';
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
const RELEASE_FRONT_DOWN_CURL = `if [[ -n \${FAKE_FRONT_DOWN:-} && $* == *127.0.0.1* ]]; then
  for job in "$FAKE_STATE"/*_${FRONT}; do [[ -e $job ]] && exit 7; done
fi
${RELEASE_CURL}`;

type Fx = ReturnType<typeof fixture>;
// The launchctl calls that load or unload a job, in order.
const jobs = (calls: string) => calls.split('\n').filter((line) => /^launchctl (bootstrap|bootout) /.test(line))
  .map((line) => line.replace(/ '?\/.*\/([^/]+)\.plist'?$/, ' $1'));

// A first install in the supported pair-only mode, with or without mesh-web in the switch.
function installed(opts: {meshWeb?: boolean} = {}): Fx {
  const fx = fixture({fakes: {...FAKES, curl: CURL}});
  if (opts.meshWeb ?? true) writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
  const first = install(fx);
  assert.equal(first.status, 0, first.output);
  return fx;
}

function pair(fx: Fx, action: string, env: Record<string, string> = {}) {
  return install(fx, ['--pair', action], env);
}

function legacyBackendPlist(fx: Pick<Fx, 'home' | 'fakes'>, server: string, python = path.join(fx.fakes, 'python3'), extraEnv = ''): void {
  fs.mkdirSync(path.dirname(server), {recursive: true});
  if (!fs.existsSync(server)) fs.writeFileSync(server, '');
  fs.mkdirSync(path.dirname(python), {recursive: true});
  if (!fs.existsSync(python)) writeExecutable(python, 'exit 97');
  const front = readJob(path.join(fx.home, 'Library/LaunchAgents', `${FRONT}.plist`));
  const env = front.EnvironmentVariables;
  const port = env.MESH_PORT;
  const log = path.join(fx.home, 'Library/Logs/session-mesh/backend.log');
  fs.writeFileSync(path.join(fx.home, 'Library/LaunchAgents', `${BACKEND}.plist`), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${BACKEND}</string>
<key>ProgramArguments</key><array><string>${python}</string><string>${server}</string></array>
<key>EnvironmentVariables</key><dict>
<key>MESH_RUNTIME_DIR</key><string>${env.MESH_RUNTIME_DIR}</string>
<key>PATH</key><string>${env.PATH}</string>
<key>LANG</key><string>${env.LANG}</string>
<key>MESH_PORT</key><string>${port}</string>
<key>MESH_FRONT</key><string>1</string>
<key>MESH_FRONT_OWNS_STATE</key><string>1</string>
${extraEnv}
</dict>
<key>WorkingDirectory</key><string>${fx.home}</string>
<key>LimitLoadToSessionType</key><string>${front.LimitLoadToSessionType}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>${log}</string>
<key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`);
}
function historicalSourcePair(fx: Fx): {front: string; backend: string} {
  const oldRoot = path.join(fx.root, 'previous-checkout');
  const oldPython = path.join(fx.root, 'previous-venv/bin/python');
  fs.mkdirSync(path.join(oldRoot, 'static'), {recursive: true});
  fs.writeFileSync(path.join(oldRoot, 'server.py'), '');
  fs.mkdirSync(path.dirname(oldPython), {recursive: true});
  writeExecutable(oldPython, 'exit 97');
  const frontPath = plistFile(fx, FRONT);
  const front = fs.readFileSync(frontPath, 'utf8')
    .replace(`${fx.checkout}/static`, `${oldRoot}/static`);
  fs.writeFileSync(frontPath, front);
  const opam = plist(fx, FRONT).EnvironmentVariables.MESH_OPAM_SWITCH;
  const opamEntry = opam ? `<key>MESH_OPAM_SWITCH</key><string>${opam}</string>` : '';
  legacyBackendPlist(fx, path.join(oldRoot, 'server.py'), oldPython, opamEntry);
  return {front, backend: fs.readFileSync(plistFile(fx, BACKEND), 'utf8')};
}
function addExtraJobKey(file: string): void {
  const before = fs.readFileSync(file, 'utf8');
  const after = before.replace(/\n<\/dict>\s*<\/plist>/, '\n<key>StartInterval</key><integer>1</integer>\n</dict></plist>');
  assert.notEqual(after, before);
  fs.writeFileSync(file, after);
}
const present = (fx: Fx, label: string) => fs.existsSync(plistFile(fx, label));

describe('install.sh --pair (macOS): mesh-web alone', () => {
  test('a complete old source pair from another checkout and venv migrates without Python', () => {
    const fx = installed();
    historicalSourcePair(fx);
    const done = install(fx);
    assert.equal(done.status, 0, done.output);
    assert.ok(!present(fx, BACKEND) && loaded(fx, GUI, FRONT));
    assert.equal(plist(fx, FRONT).ProgramArguments[1], path.join(fx.checkout, 'static'));
    assert.match(done.stdout, /removed io\.session-mesh\.backend/);
  });

  test('a same-checkout old backend without server.py is refused before migration', () => {
    const fx = installed();
    const server = path.join(fx.checkout, 'server.py');
    legacyBackendPlist(fx, server);
    fs.rmSync(server);
    const before = fs.readFileSync(plistFile(fx, BACKEND));
    const done = install(fx);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /server\.py or Python runtime is unavailable; it cannot be restored/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.readFileSync(plistFile(fx, BACKEND)).toString('hex'), before.toString('hex'));
    assert.ok(loaded(fx, GUI, FRONT));
  });

  test('an old source pair without its Python runtime is refused before migration', () => {
    const fx = installed();
    historicalSourcePair(fx);
    fs.rmSync(path.join(fx.root, 'previous-venv/bin/python'));
    const done = install(fx);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /server\.py or Python runtime is unavailable; it cannot be restored/);
    assert.deepEqual(jobs(done.calls), []);
    assert.ok(present(fx, BACKEND) && loaded(fx, GUI, FRONT));
  });

  for (const [label, change] of [
    ['extra backend key', (fx: Fx) => addExtraJobKey(plistFile(fx, BACKEND))],
    ['extra front key', (fx: Fx) => addExtraJobKey(plistFile(fx, FRONT))],
    ['symlinked front', (fx: Fx) => {
      const frontPath = plistFile(fx, FRONT);
      const target = `${frontPath}.target`;
      fs.renameSync(frontPath, target);
      fs.symlinkSync(target, frontPath);
    }],
  ] as const) {
    test(`a historical source pair with ${label} is refused before jobs change`, () => {
      const fx = installed();
      historicalSourcePair(fx);
      change(fx);
      const done = install(fx);
      assert.equal(done.status, 1, done.output);
      assert.match(done.stderr, /not the legacy backend job this installer writes/);
      assert.deepEqual(jobs(done.calls), []);
      assert.ok(present(fx, BACKEND) && loaded(fx, GUI, FRONT));
    });
  }

  test('a port with leading zeroes is refused before starting a pair', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const done = install(fx, [], {MESH_PORT: '007690'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /MESH_PORT must be a port number/);
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
    assert.ok(!loaded(fx, GUI, FRONT) && !loaded(fx, GUI, BACKEND));
  });
  test('a first install runs the pair: mesh-web loaded, no backend, no web job', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const first = install(fx);
    assert.equal(first.status, 0, first.output);
    assert.ok(!present(fx, WEB) && !present(fx, BACKEND) && present(fx, FRONT));
    assert.ok(!loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
    assert.match(first.stdout, /pair mode: mesh-web .*no Python server/);
  });

  test('a failed source-to-pair migration restores the exact legacy standalone plist', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const first = install(fx);
    assert.equal(first.status, 0, first.output);
    const frontPath = plistFile(fx, FRONT);
    const webPath = plistFile(fx, WEB);
    const oldCheckout = path.join(fx.root, 'previous-checkout');
    fs.mkdirSync(oldCheckout);
    fs.writeFileSync(path.join(oldCheckout, 'server.py'), '');
    const prior = fs.readFileSync(frontPath, 'utf8')
      .replaceAll(FRONT, WEB)
      .replace(path.join(fx.switchBin, 'mesh-web'), path.join(fx.fakes, 'python3'))
      .replace(path.join(fx.checkout, 'static'), path.join(oldCheckout, 'server.py'));
    fs.rmSync(frontPath);
    fs.writeFileSync(webPath, prior);
    fs.mkdirSync(path.dirname(stateFile(fx, `gui/${UID}`, WEB)), {recursive: true});
    fs.writeFileSync(stateFile(fx, `gui/${UID}`, WEB), 'running\n');

    const migrated = install(fx, [], {FAKE_BOOTSTRAP_FAIL: FRONT});

    assert.equal(migrated.status, 1, migrated.output);
    assert.match(migrated.stderr, /previously loaded standalone job was restored for rollback/);
    assert.equal(fs.readFileSync(webPath, 'utf8'), prior);
    assert.ok(loaded(fx, `gui/${UID}`, WEB));
    assert.ok(!present(fx, FRONT) && !loaded(fx, `gui/${UID}`, FRONT));
  });

  test('a failed source switch restores current before reloading a release-owned standalone job', () => {
    const fx = fixture();
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const first = install(fx);
    assert.equal(first.status, 0, first.output);

    const share = path.join(fx.home, '.local/share/session-mesh');
    const release = path.join(share, 'releases/v1.0.0');
    const current = path.join(share, 'current');
    const python = path.join(release, 'bin/mesh-python');
    const server = path.join(release, 'app/server.py');
    fs.mkdirSync(path.dirname(python), {recursive: true});
    fs.mkdirSync(path.dirname(server), {recursive: true});
    writeExecutable(python, 'exit 97');
    fs.writeFileSync(server, '# old release web server\n');
    fs.symlinkSync('releases/v1.0.0', current);

    const frontPath = plistFile(fx, FRONT);
    const webPath = plistFile(fx, WEB);
    const original = fs.readFileSync(frontPath, 'utf8')
      .replaceAll(FRONT, WEB)
      .replace(path.join(fx.switchBin, 'mesh-web'), python)
      .replace(path.join(fx.checkout, 'static'), path.join(current, 'app/server.py'));
    fs.writeFileSync(webPath, original);
    fs.rmSync(frontPath);
    fs.rmSync(stateFile(fx, GUI, FRONT), {force: true});
    const webState = stateFile(fx, GUI, WEB);
    fs.mkdirSync(path.dirname(webState), {recursive: true});
    fs.writeFileSync(webState, 'running\n');

    const currentGuard = `[[ $label != ${WEB} || -L "$HOME/.local/share/session-mesh/current" ]] || exit 6\n`;
    const bootstrapLine = 'echo running > "$(state "$2/$label")" ;;';
    assert.ok(LAUNCHCTL.includes(bootstrapLine));
    const launchctl = LAUNCHCTL.replace(bootstrapLine, `${currentGuard}    ${bootstrapLine}`);
    const curl = `[[ $* == *--unix-socket* ]] && exit 7
if [[ $* == *127.0.0.1* ]]; then
  [[ -L "$HOME/.local/share/session-mesh/current" && -f "$FAKE_WEB_STATE" ]] && exit 0 || exit 7
fi
exit 0`;
    writeExecutable(path.join(fx.fakes, 'launchctl'), launchctl);
    writeExecutable(path.join(fx.fakes, 'curl'), curl);

    const failed = install(fx, ['--from-source'], {FAKE_BOOTSTRAP_FAIL: FRONT, FAKE_WEB_STATE: webState});
    assert.equal(failed.status, 1, failed.output);
    assert.match(failed.stderr, /previously loaded standalone job was restored for rollback/);
    assert.equal(fs.readlinkSync(current), 'releases/v1.0.0');
    assert.equal(fs.readFileSync(webPath, 'utf8'), original);
    assert.ok(loaded(fx, GUI, WEB));
    assert.ok(!fs.existsSync(frontPath) && !loaded(fx, GUI, FRONT));
    assert.match(failed.calls, new RegExp(`launchctl bootstrap ${GUI.replace('/', '\\/')} .*${WEB}\\.plist`));
  });

  test('a legacy backend plist symlink is refused before the installer removes it', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const backend = plistFile(fx, BACKEND);
    fs.symlinkSync(plistFile(fx, FRONT), backend);
    const done = install(fx);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /io\.session-mesh\.backend\.plist is not a regular file/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.lstatSync(backend).isSymbolicLink(), true);
    assert.ok(loaded(fx, GUI, FRONT));
  });

  test('a regular custom backend plist is refused before the installer removes it', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const backend = plistFile(fx, BACKEND);
    legacyBackendPlist(fx, path.join(fx.root, 'custom-backend.py'));
    const before = fs.readFileSync(backend, 'utf8');
    const done = install(fx);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /io\.session-mesh\.backend\.plist is not the legacy backend job this installer writes/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.readFileSync(backend, 'utf8'), before);
    assert.ok(loaded(fx, GUI, FRONT));
  });

  test('a backend plist with a spoofed interpreter is refused without replacing it', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const backend = plistFile(fx, BACKEND);
    legacyBackendPlist(fx, path.join(fx.checkout, 'server.py'), path.join(fx.root, 'custom-python'));
    const before = fs.readFileSync(backend, 'utf8');
    const done = install(fx);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /io\.session-mesh\.backend\.plist is not the legacy backend job this installer writes/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.readFileSync(backend, 'utf8'), before);
    assert.ok(loaded(fx, GUI, FRONT));
  });

  test('a backend plist with an extra environment behavior is refused without replacing it', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const backend = plistFile(fx, BACKEND);
    legacyBackendPlist(fx, path.join(fx.checkout, 'server.py'), path.join(fx.fakes, 'python3'),
      '<key>PYTHONPATH</key><string>/custom/modules</string>');
    const before = fs.readFileSync(backend, 'utf8');
    const done = install(fx);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /io\.session-mesh\.backend\.plist is not the legacy backend job this installer writes/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.readFileSync(backend, 'utf8'), before);
    assert.ok(loaded(fx, GUI, FRONT));
  });

  test('a previous bundle backend is recognized when switching to another install', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const previous = path.join(fx.root, 'previous-bundle');
    fs.mkdirSync(path.join(previous, 'bin'), {recursive: true});
    fs.mkdirSync(path.join(previous, 'app'), {recursive: true});
    fs.mkdirSync(path.join(previous, 'libexec'), {recursive: true});
    fs.writeFileSync(path.join(previous, 'env.sh'), '# bundle environment\n');
    fs.writeFileSync(path.join(previous, 'app/server.py'), '# previous server\n');
    writeExecutable(path.join(previous, 'bin/mesh-python'), 'exit 97');
    writeExecutable(path.join(previous, 'libexec/mesh-ptyhost'), 'exit 97');
    legacyBackendPlist(fx, path.join(previous, 'app/server.py'), path.join(previous, 'bin/mesh-python'));
    const done = install(fx, ['--switch-from-bundle']);
    assert.equal(done.status, 0, done.output);
    assert.ok(!present(fx, BACKEND) && present(fx, FRONT));
    assert.ok(loaded(fx, GUI, FRONT));
  });

  test('--pair disable refuses and preserves a custom regular backend plist', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const backend = plistFile(fx, BACKEND);
    legacyBackendPlist(fx, path.join(fx.root, 'custom-backend.py'));
    const before = fs.readFileSync(backend, 'utf8');
    const done = install(fx, ['--pair', 'disable']);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /io\.session-mesh\.backend\.plist is not the legacy backend job this installer writes/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.readFileSync(backend, 'utf8'), before);
    assert.ok(loaded(fx, GUI, FRONT));
    assert.ok(!present(fx, WEB));
  });

  test('--uninstall refuses and preserves a custom regular backend plist before stopping jobs', () => {
    const fx = installed();
    const enabled = pair(fx, 'enable');
    const code = enabled.error && 'code' in enabled.error ? enabled.error.code : undefined;
    const failure = !enabled.error ? 'none' : code === 'ETIMEDOUT' ? 'timeout' : code === 'ENOBUFS' ? 'buffer_limit' : 'other';
    const signal = enabled.signal === null ? 'none'
      : enabled.signal === 'SIGTERM' || enabled.signal === 'SIGKILL' ? enabled.signal : 'other';
    assert.equal(enabled.status, 0, `pair enable: error=${failure}, signal=${signal}`);
    const backend = plistFile(fx, BACKEND);
    legacyBackendPlist(fx, path.join(fx.root, 'custom-backend.py'));
    const before = fs.readFileSync(backend, 'utf8');
    const done = install(fx, ['--uninstall']);
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /io\.session-mesh\.backend\.plist is not the legacy backend job this installer writes/);
    assert.deepEqual(jobs(done.calls), []);
    assert.equal(fs.readFileSync(backend, 'utf8'), before);
    assert.ok(present(fx, FRONT) && loaded(fx, GUI, FRONT));
  });

  test('a first install without a usable mesh-web is refused without Python fallback', () => {
    const missing = fixture({fakes: {...FAKES, curl: CURL}});
    fs.rmSync(path.join(missing.switchBin, 'mesh-web'), {force: true});
    fs.rmSync(path.join(missing.fakes, 'mesh-web'), {force: true});
    const first = install(missing, [], {PATH: missing.fakes});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /pair mode needs mesh-web.*nothing was changed/);
    assert.ok(!present(missing, WEB) && !present(missing, BACKEND) && !present(missing, FRONT));
    const down = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(down.switchBin, 'mesh-web'), 'exit 97');
    const fell = install(down, [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(fell.status, 1, fell.output);
    assert.match(fell.stderr, /no Python server.*there is no earlier installation to go back to/);
    assert.ok(!present(down, WEB) && !present(down, BACKEND) && !present(down, FRONT));
    assert.ok(!loaded(down, GUI, WEB) && !loaded(down, GUI, FRONT));
  });

  test('a first install whose pair does not answer is refused with no Python fallback', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    const first = install(fx, [], {FAKE_WEB_DOWN: '1'});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /installer: pair mode \(mesh-web\) was not kept: it did not answer on 127\.0\.0\.1:\d+, this installation has no Python server for standalone mode \(server\.py alone\), and there is no earlier installation to go back to \(logs: /);
    assert.ok(!present(fx, BACKEND) && !present(fx, FRONT));
  });

  test('--pair disable is refused, and status reports pair mode without changing anything', () => {
    const fx = installed();
    assert.ok(!present(fx, WEB) && !present(fx, BACKEND) && present(fx, FRONT));
    const disabled = pair(fx, 'disable');
    assert.equal(disabled.status, 1, disabled.output);
    assert.match(disabled.stderr, /has no Python server/);
    assert.deepEqual(jobs(disabled.calls), []);
    const status = pair(fx, 'status');
    assert.equal(status.status, 0, status.output);
    assert.match(status.stdout, /runs in pair mode/);
    assert.match(status.stdout, new RegExp(`${FRONT}: loaded`));
    assert.deepEqual(jobs(status.calls), []);
  });

  test('--pair enable keeps mesh-web alone', () => {
    const fx = installed();
    const done = pair(fx, 'enable');
    assert.equal(done.status, 0, done.output);
    assert.ok(!present(fx, BACKEND), 'no Python server behind mesh-web');
    const front = plist(fx, FRONT);
    assert.deepEqual(front.ProgramArguments, [path.join(fx.switchBin, 'mesh-web'), path.join(fx.checkout, 'static')]);
    assert.equal(front.EnvironmentVariables.MESH_PORT, '7690');
    assert.equal(front.EnvironmentVariables.MESH_FRONT, undefined);
    assert.ok((front.ExitTimeOut as number) > 10, 'mesh-web stops within 10 s: launchd must wait longer');
    for (const job of [front]) {
      assert.equal(job.EnvironmentVariables.MESH_RUNTIME_DIR, defaultRuntime(fx));
      assert.deepEqual(job.KeepAlive, {SuccessfulExit: false});
      assert.equal(job.ThrottleInterval, 30);
    }
    assert.ok(!present(fx, WEB));
    assert.deepEqual(jobs(done.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
    assert.ok(!loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
    assert.match(done.stdout, /pair mode: mesh-web/);
    const status = pair(fx, 'status');
    assert.match(status.stdout, /runs in pair mode/);
    assert.match(status.stdout, new RegExp(`${WEB}: not installed`));
  });

  // A standalone install moves to the pair on its next run without --pair, on the same port and
  // The token and cookie generation stay the same files through a pair-only rerun.
  test('a pair-only rerun keeps the port, token and cookie generation', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    writeExecutable(path.join(fx.switchBin, 'mesh-web'), 'exit 97');
    assert.equal(install(fx, [], {MESH_PORT: '7712'}).status, 0);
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
    assert.doesNotMatch(rerun.stdout, /moved from standalone mode/);
    assert.ok(!present(fx, WEB) && !present(fx, BACKEND) && present(fx, FRONT));
    assert.ok(!loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
    assert.deepEqual(jobs(rerun.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
    for (const label of [FRONT]) {
      assert.equal(plist(fx, label).EnvironmentVariables.MESH_PORT, '7712', label);
      assert.equal(plist(fx, label).EnvironmentVariables.MESH_RUNTIME_DIR, defaultRuntime(fx), label);
    }
    assert.deepEqual(kept(), before);
  });

  test('a pair rerun whose web server does not answer refuses without standalone fallback', () => {
    const fx = installed();
    const rerun = install(fx, [], {FAKE_FRONT_DOWN: '1'});
    assert.equal(rerun.status, 1, rerun.output);
    assert.match(rerun.output, /server does not answer/);
    assert.ok(!present(fx, WEB) && !present(fx, BACKEND) && present(fx, FRONT));
  });

  test('--pair enable is idempotent and a rerun keeps the pair', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const files = [FRONT].map((label) => fs.readFileSync(plistFile(fx, label), 'utf8'));
    const again = pair(fx, 'enable');
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(jobs(again.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
    assert.deepEqual([FRONT].map((label) => fs.readFileSync(plistFile(fx, label), 'utf8')), files);
    const rerun = install(fx);
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(present(fx, FRONT) && !present(fx, WEB) && loaded(fx, GUI, FRONT) && !loaded(fx, GUI, WEB));
  });

  test('--pair disable refuses and leaves mesh-web running', () => {
    const fx = installed();
    const done = pair(fx, 'disable');
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /has no Python server/);
    assert.deepEqual(jobs(done.calls), []);
    assert.ok(present(fx, FRONT) && !present(fx, WEB) && loaded(fx, GUI, FRONT));
  });

  test('a pair that does not answer refuses without switching to standalone mode', () => {
    const fx = installed();
    const done = pair(fx, 'enable', {FAKE_FRONT_DOWN: '1'});
    assert.equal(done.status, 1, done.output);
    assert.match(done.output, /server does not answer/);
    assert.ok(!present(fx, WEB) && !present(fx, BACKEND) && present(fx, FRONT));
  });

  test('a front job that fails to bootstrap does not install a Python web job', () => {
    const fx = installed();
    const done = pair(fx, 'enable', {FAKE_BOOTSTRAP_FAIL: FRONT});
    assert.equal(done.status, 1, done.output);
    assert.ok(!present(fx, WEB) && !present(fx, BACKEND) && present(fx, FRONT));
    assert.ok(!loaded(fx, GUI, WEB) && !loaded(fx, GUI, BACKEND) && !loaded(fx, GUI, FRONT));
  });

  test('a first install without mesh-web is refused before any change', () => {
    const fx = fixture({fakes: {...FAKES, curl: CURL}});
    fs.rmSync(path.join(fx.switchBin, 'mesh-web'), {force: true});
    fs.rmSync(path.join(fx.fakes, 'mesh-web'), {force: true});
    const done = install(fx, [], {PATH: fx.fakes});
    assert.equal(done.status, 1, done.output);
    assert.match(done.stderr, /pair mode needs mesh-web.*nothing was changed/);
    assert.deepEqual(jobs(done.calls), []);
    assert.ok(!present(fx, WEB) && !present(fx, FRONT));
  });

  test('--uninstall in pair mode unloads mesh-web and removes its agent', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    const done = install(fx, ['--uninstall']);
    assert.equal(done.status, 0, done.output);
    assert.deepEqual(jobs(done.calls), [`launchctl bootout ${GUI}/${FRONT}`]);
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
    assert.match(done.stderr, /pair mode controls are available for launchd agents only/);
    assert.deepEqual(jobs(done.calls), []);
  });

  test('release upgrades stay pair-only and standalone mode remains refused', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_CURL});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    const agents = path.join(fx.home, 'Library/LaunchAgents');
    assert.ok(fs.existsSync(path.join(agents, `${FRONT}.plist`)));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, releaseInstaller(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(fs.existsSync(path.join(agents, `${FRONT}.plist`)));
    assert.ok(!fs.existsSync(path.join(agents, `${WEB}.plist`)));
    publish(fx, 'v1.2.0');
    setLatest(fx, 'v1.2.0');
    const refusedUpgrade = run(fx, releaseInstaller(fx), ['--upgrade', '--pair', 'disable']);
    assert.equal(refusedUpgrade.status, 1, refusedUpgrade.output);
    assert.match(refusedUpgrade.stderr, /--upgrade --pair disable keeps a standalone install standalone/);
    assert.doesNotMatch(refusedUpgrade.calls, /curl .*https:/);
    assert.equal(current(fx), 'releases/v1.1.0');
    const disable = run(fx, releaseInstaller(fx), ['--pair', 'disable']);
    assert.equal(disable.status, 1, disable.output);
    assert.match(disable.stderr, /has no Python server/);
    assert.deepEqual(jobs(disable.calls), []);
    assert.equal(current(fx), 'releases/v1.1.0');
  });

  test('a release whose bundle has no Python loads mesh-web alone and refuses standalone mode before any change', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_CURL});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0', {noPython: true});
    const agents = path.join(fx.home, 'Library/LaunchAgents');
    const refused = run(fx, downloaded(fx, 'v1.0.0'), ['--pair', 'disable']);
    assert.notEqual(refused.status, 0);
    assert.match(refused.output, /has no Python server \(standalone mode\)/);
    assert.ok(!fs.existsSync(path.join(agents, `${WEB}.plist`)) && !fs.existsSync(path.join(agents, `${FRONT}.plist`)));
    const first = run(fx, downloaded(fx, 'v1.0.0'));
    assert.equal(first.status, 0, first.output);
    assert.ok(fs.existsSync(path.join(agents, `${FRONT}.plist`)) && !fs.existsSync(path.join(agents, `${WEB}.plist`)));
    const disable = run(fx, releaseInstaller(fx), ['--pair', 'disable']);
    assert.notEqual(disable.status, 0);
    assert.match(disable.output, /has no Python server/);
    assert.deepEqual(jobs(disable.calls), []);
  });

  test('a first install of a release whose bundle has no Python and whose mesh-web does not answer is refused: nothing to go back to', () => {
    const fx = releaseFixture({...FAKES, curl: `if [[ -n \${FAKE_WEB_DOWN:-} && $* == *127.0.0.1* ]]; then exit 7; fi\n${RELEASE_CURL}`});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0', {noPython: true});
    const agents = path.join(fx.home, 'Library/LaunchAgents');
    const first = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_WEB_DOWN: '1'});
    assert.equal(first.status, 1, first.output);
    assert.match(first.stderr, /installer: pair mode \(mesh-web\) was not kept: it did not answer on 127\.0\.0\.1:\d+, \S+ has no Python server for standalone mode \(server\.py alone\), and there is no earlier installation to go back to \(logs: /);
    assert.ok(!fs.existsSync(path.join(agents, `${FRONT}.plist`)) && !fs.existsSync(path.join(agents, `${BACKEND}.plist`)));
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
    assert.ok(!fs.existsSync(path.join(agents, `${BACKEND}.plist`)));
    assert.ok(!fs.existsSync(path.join(agents, `${WEB}.plist`)));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, releaseInstaller(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.deepEqual(jobs(upgrade.calls), [`launchctl bootout ${GUI}/${FRONT}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
    assert.ok(!fs.existsSync(path.join(agents, `${WEB}.plist`)));
    const back = run(fx, releaseInstaller(fx), ['--rollback']);
    assert.equal(back.status, 0, back.output);
    const runtime = path.join(fx.root, 'runtime');
    assert.equal(readJob(path.join(agents, 'io.session-mesh.pty.plist')).EnvironmentVariables.MESH_RUNTIME_DIR, runtime);
    assert.doesNotMatch(back.calls, /--unix-socket/, back.calls);
    assert.doesNotMatch(back.output, /RUNTIME_DIR: unbound variable/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.deepEqual(jobs(back.calls).slice(-1), [`launchctl bootstrap ${GUI} ${FRONT}`]);
    const loadedJob = (label: string) => fs.existsSync(path.join(fx.state, `${GUI}/${label}`.replaceAll('/', '_')));
    assert.ok(loadedJob(FRONT) && !loadedJob(BACKEND) && !loadedJob(WEB));
  });

  test('release upgrade refuses a pair plist with a modified native program before any change', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_CURL});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    const enabled = run(fx, releaseInstaller(fx), ['--pair', 'enable']);
    assert.equal(enabled.status, 0, enabled.output);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const front = plistFile(fx, FRONT);
    const customized = fs.readFileSync(front, 'utf8').replace('/bin/mesh-web', '/bin/custom-web');
    fs.writeFileSync(front, customized);

    const refused = run(fx, releaseInstaller(fx), ['--upgrade']);

    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.stderr, /is not the native pair job this release writes/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.equal(fs.readFileSync(front, 'utf8'), customized);
    assert.deepEqual(jobs(refused.calls), []);
  });

  test('an old two-unit pair release cannot be rolled back to until pair mode is disabled', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_CURL});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    assert.equal(run(fx, releaseInstaller(fx), ['--pair', 'enable']).status, 0);
    legacyBackendPlist(fx, path.join(fx.share, 'current/app/server.py'), path.join(fx.share, 'current/bin/mesh-python'));
    const legacyTemplate = path.join(fx.share, 'releases/v1.0.0/app/systemd/session-mesh-backend.service.in');
    fs.mkdirSync(path.dirname(legacyTemplate), {recursive: true});
    fs.writeFileSync(legacyTemplate, 'legacy pair backend template\n');
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, releaseInstaller(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.ok(!present(fx, BACKEND));
    assert.equal(current(fx), 'releases/v1.1.0');

    const rollback = run(fx, releaseInstaller(fx), ['--rollback']);
    assert.equal(rollback.status, 1, rollback.output);
    assert.match(rollback.stderr, /release v1\.0\.0 uses the legacy pair backend, which this installer removes; switch to standalone first/);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.ok(loaded(fx, GUI, FRONT) && !loaded(fx, GUI, BACKEND));
    assert.deepEqual(jobs(rollback.calls), []);
  });

  test('a failed release upgrade restores the previous pair front and backend on their old port', () => {
    const failNewPort = `[[ $* != *127.0.0.1:7711* ]] || exit 7\n${RELEASE_CURL}`;
    const fx = releaseFixture({...FAKES, curl: failNewPort});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    assert.equal(run(fx, releaseInstaller(fx), ['--pair', 'enable']).status, 0);
    const agents = path.join(fx.home, 'Library/LaunchAgents');
    const oldFront = fs.readFileSync(path.join(agents, `${FRONT}.plist`), 'utf8');
    legacyBackendPlist(fx, path.join(fx.share, 'current/app/server.py'), path.join(fx.share, 'current/bin/mesh-python'));
    const oldBackend = fs.readFileSync(path.join(agents, `${BACKEND}.plist`), 'utf8');
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, releaseInstaller(fx), ['--upgrade'], {MESH_PORT: '7711'});
    assert.equal(upgrade.status, 1, upgrade.output);
    assert.match(upgrade.stderr, /v1\.0\.0 runs again/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.equal(fs.readFileSync(path.join(agents, `${FRONT}.plist`), 'utf8'), oldFront);
    assert.equal(fs.readFileSync(path.join(agents, `${BACKEND}.plist`), 'utf8'), oldBackend);
    assert.ok(loaded(fx, GUI, FRONT) && loaded(fx, GUI, BACKEND));
  });

  test('a failed mesh-web-only release upgrade restores the previous front and its port', () => {
    const failNewPort = `[[ $* != *127.0.0.1:7711* ]] || exit 7\n${RELEASE_CURL}`;
    const fx = releaseFixture({...FAKES, curl: failNewPort});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    assert.equal(run(fx, releaseInstaller(fx), ['--pair', 'enable'], {MESH_PORT: '7690'}).status, 0);
    const front = path.join(fx.home, 'Library/LaunchAgents', `${FRONT}.plist`);
    const oldFront = fs.readFileSync(front, 'utf8');
    assert.ok(!present(fx, BACKEND));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');

    const failed = run(fx, releaseInstaller(fx), ['--upgrade'], {MESH_PORT: '7711'});
    assert.equal(failed.status, 1, failed.output);
    assert.match(failed.stderr, /v1\.0\.0 runs again/);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.equal(fs.readFileSync(front, 'utf8'), oldFront);
    assert.ok(failed.calls.includes('127.0.0.1:7690'), 'rollback probes the restored front port');
    assert.ok(loaded(fx, GUI, FRONT) && !loaded(fx, GUI, BACKEND));
  });

  test('release rollback refuses a custom regular backend plist before stopping jobs or moving current', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_CURL});
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    assert.equal(run(fx, releaseInstaller(fx), ['--pair', 'enable']).status, 0);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    assert.equal(run(fx, releaseInstaller(fx), ['--upgrade']).status, 0);
    legacyBackendPlist(fx, path.join(fx.share, 'current/app/server.py'), path.join(fx.share, 'current/bin/mesh-python'),
      '<key>PYTHONPATH</key><string>/custom/modules</string>');
    const backend = plistFile(fx, BACKEND);
    const before = fs.readFileSync(backend, 'utf8');
    fs.writeFileSync(path.join(fx.state, `${GUI}/${BACKEND}`.replaceAll('/', '_')), '');

    const rollback = run(fx, releaseInstaller(fx), ['--rollback']);
    assert.equal(rollback.status, 1, rollback.output);
    assert.match(rollback.stderr, /io\.session-mesh\.backend\.plist is not the legacy backend job this installer writes/);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.equal(fs.readFileSync(backend, 'utf8'), before);
    assert.ok(loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT));
    assert.deepEqual(jobs(rollback.calls), []);
  });

  test('a failed release upgrade restores an earlier pair backend before restarting mesh-web', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_FRONT_DOWN_CURL, 'mesh-ptyhost': 'exit 97'});
    writeExecutable(path.join(fx.fakes, 'mesh-ptyhost'), 'exit 97');
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    fs.mkdirSync(path.join(fx.home, 'Library/Application Support'), {recursive: true, mode: 0o700});
    publish(fx, 'v1.0.0');
    assert.equal(run(fx, downloaded(fx, 'v1.0.0')).status, 0);
    assert.equal(run(fx, releaseInstaller(fx), ['--pair', 'enable']).status, 0);
    legacyBackendPlist(fx, path.join(fx.share, 'current/app/server.py'), path.join(fx.share, 'current/bin/mesh-python'));
    const loadedFile = path.join(fx.state, `${GUI}/${BACKEND}`.replaceAll('/', '_'));
    fs.writeFileSync(loadedFile, '');
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const failed = run(fx, releaseInstaller(fx), ['--upgrade'], {FAKE_FRONT_DOWN: '1'});
    assert.equal(failed.status, 1, failed.output);
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.ok(present(fx, BACKEND), 'the earlier backend plist is restored after reverting the release');
    assert.deepEqual(jobs(failed.calls).slice(-2), [`launchctl bootstrap ${GUI} ${BACKEND}`, `launchctl bootstrap ${GUI} ${FRONT}`]);
  });

  test('a failed first release upgrade restores the source pair front plist byte for byte', () => {
    const failNewPort = `[[ $* != *127.0.0.1:7711* ]] || exit 7\n${RELEASE_FRONT_DOWN_CURL}`;
    const fx = releaseFixture({...FAKES, curl: failNewPort, 'mesh-ptyhost': 'exit 97'});
    writeExecutable(path.join(fx.fakes, 'mesh-web'), 'exit 97');
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    const {checkout} = fixture(); // Redirect daemon discovery during the source install too.
    const source = run(fx, path.join(checkout, 'install.sh'), ['--pair', 'enable', '--ptyhost', path.join(fx.fakes, 'mesh-ptyhost')], {MESH_PORT: '7690'});
    assert.equal(source.status, 0, source.output);
    const front = path.join(fx.home, 'Library/LaunchAgents', `${FRONT}.plist`);
    const before = fs.readFileSync(front);
    assert.ok(loaded(fx, GUI, FRONT));

    publish(fx, 'v1.0.0');
    const failed = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_TAG: 'v1.0.0', MESH_PORT: '7711'});
    assert.equal(failed.status, 1, failed.output);
    assert.match(failed.stderr, /the installation it replaced .*front\.plist as it was/);
    assert.match(failed.stderr, /runs again/);
    assert.equal(fs.readFileSync(front).toString('hex'), before.toString('hex'));
    assert.ok(failed.calls.includes('127.0.0.1:7690'), 'rollback probes the restored source front port');
    assert.ok(loaded(fx, GUI, FRONT));
    assert.ok(!fs.existsSync(path.join(fx.share, 'current')));
  });

  test('a failed first release install restores an old source pair from another checkout and venv', () => {
    const fx = releaseFixture({...FAKES, curl: RELEASE_FRONT_DOWN_CURL, 'mesh-ptyhost': 'exit 97'});
    writeExecutable(path.join(fx.fakes, 'mesh-web'), 'exit 97');
    writeExecutable(path.join(fx.fakes, 'plutil'), `exec "${process.execPath}" --experimental-strip-types "${path.join(SOURCE, 'tests/fixtures/fake-plutil.ts')}" "$@"`);
    const {checkout} = fixture(); // Redirect daemon discovery during the source install too.
    const source = run(fx, path.join(checkout, 'install.sh'), ['--pair', 'enable', '--ptyhost', path.join(fx.fakes, 'mesh-ptyhost')]);
    assert.equal(source.status, 0, source.output);
    const frontPath = path.join(fx.home, 'Library/LaunchAgents', `${FRONT}.plist`);
    const backendPath = path.join(fx.home, 'Library/LaunchAgents', `${BACKEND}.plist`);
    const oldRoot = path.join(fx.root, 'previous-checkout');
    const oldPython = path.join(fx.root, 'previous-venv/bin/python');
    fs.mkdirSync(path.join(oldRoot, 'static'), {recursive: true});
    fs.writeFileSync(path.join(oldRoot, 'server.py'), '');
    fs.mkdirSync(path.dirname(oldPython), {recursive: true});
    writeExecutable(oldPython, 'exit 97');
    fs.writeFileSync(frontPath, fs.readFileSync(frontPath, 'utf8')
      .replace(`${checkout}/static`, `${oldRoot}/static`));
    const opam = readJob(frontPath).EnvironmentVariables.MESH_OPAM_SWITCH;
    legacyBackendPlist(fx, path.join(oldRoot, 'server.py'), oldPython,
      opam ? `<key>MESH_OPAM_SWITCH</key><string>${opam}</string>` : '');
    const frontBefore = fs.readFileSync(frontPath);
    const backendBefore = fs.readFileSync(backendPath);
    const backendLoaded = path.join(fx.state, `${GUI}/${BACKEND}`.replaceAll('/', '_'));
    fs.writeFileSync(backendLoaded, '');

    publish(fx, 'v1.0.0');
    const failed = run(fx, downloaded(fx, 'v1.0.0'), [], {FAKE_BAD_TAG: 'v1.0.0'});
    assert.equal(failed.status, 1, failed.output);
    assert.match(failed.stderr, /the installation it replaced .*front\.plist as it was/);
    assert.equal(fs.readFileSync(frontPath).toString('hex'), frontBefore.toString('hex'));
    assert.equal(fs.readFileSync(backendPath).toString('hex'), backendBefore.toString('hex'));
    assert.ok(loaded(fx, GUI, FRONT) && loaded(fx, GUI, BACKEND));
    assert.ok(!fs.existsSync(path.join(fx.share, 'current')));
  });

  test('a run in pair mode unloads and removes the backend agent an earlier pair left', () => {
    const fx = installed();
    assert.equal(pair(fx, 'enable').status, 0);
    // io.session-mesh.backend as an earlier installer wrote it, loaded behind mesh-web
    legacyBackendPlist(fx, path.join(fx.checkout, 'server.py'));
    const loadedFile = path.join(fx.state, `${GUI}/${BACKEND}`.replaceAll('/', '_'));
    fs.writeFileSync(loadedFile, '');
    const rerun = install(fx);
    assert.equal(rerun.status, 0, rerun.output);
    assert.ok(!present(fx, BACKEND) && !loaded(fx, GUI, BACKEND) && loaded(fx, GUI, FRONT));
    assert.ok(jobs(rerun.calls).includes(`launchctl bootout ${GUI}/${BACKEND}`));
    assert.match(rerun.stdout, /removed io\.session-mesh\.backend: mesh-web answers every route/);
  });
});
