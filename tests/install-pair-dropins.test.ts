// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// install.sh on Linux, the move to pair mode of an account whose session-mesh.service has drop-ins
// (scripts/install-linux-dropins.sh): each line shown with where it goes, then a yes on a terminal
// or --migrate-dropins; the settings carried into ~/.config/session-mesh/web.env, the files kept in
// a backup directory, and both put back when the pair does not answer. Settings that cannot be
// carried are refused before any change. Releases, the fake systemctl and the fake GitHub are those
// of tests/install-release-lib.ts; nothing reaches a real service manager, port or account.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import {CURL, current, downloaded, escape, fixture, hasScript, installed, mode, publish, run, running, setLatest, systemctl, unit} from './install-release-lib.ts';

const WEB = 'session-mesh.service';
const BACKEND = 'session-mesh-backend.service';
const FRONT = 'session-mesh-web.service';
const PTY = 'session-mesh-pty.service';
const FRONT_DOWN_CURL = `[[ -n \${FAKE_WEB_DOWN:-} && $* == *127.0.0.1* ]] && exit 7\n[[ -n \${FAKE_FRONT_DOWN:-} && $* == *127.0.0.1* && -f $FAKE_STATE/${FRONT} ]] && exit 7\n${CURL}`;
type Fx = ReturnType<typeof fixture>;

const isRunning = (fx: Fx, name: string) => fs.existsSync(path.join(fx.state, name));
const present = (fx: Fx, name: string) => fs.existsSync(path.join(fx.units, name));
const changes = (calls: string) => systemctl(calls).filter((line) => / (start|stop|restart) /.test(line));
const webEnv = (fx: Fx) => path.join(fx.home, '.config/session-mesh/web.env');
const dropinDir = (fx: Fx) => path.join(fx.units, `${WEB}.d`);
const backupDir = (fx: Fx) => path.join(fx.units, `${WEB}.d.pre-pair`);

// v1.0.0 installed in standalone mode (--pair disable), the PTY host then running.
function standalone(env: Record<string, string> = {}, fakes: Record<string, string> = {}): Fx {
  const fx = fixture({curl: FRONT_DOWN_CURL, ...fakes});
  publish(fx, 'v1.0.0');
  const first = run(fx, downloaded(fx, 'v1.0.0'), ['--pair', 'disable'], env);
  assert.equal(first.status, 0, first.output);
  running(fx, PTY);
  return fx;
}

function dropin(fx: Fx, name: string, text: string): string {
  fs.mkdirSync(dropinDir(fx), {recursive: true});
  const file = path.join(dropinDir(fx), name);
  fs.writeFileSync(file, text);
  return file;
}

// The shape of a real local drop-in (umask, directories, PATH, unset session variables, loopback
// host, dictation), with the fixture's paths.
const localRuntime = (fx: Fx) => `[Service]
UMask=0077
Environment="MESH_CONF_DIR=${fx.home}/.config/session-mesh"
Environment="MESH_CACHE_DIR=${fx.home}/.cache/session-mesh"
Environment="MESH_RUNTIME_DIR=${fx.root}/runtime"
Environment="PATH=${fx.home}/.local/bin:/usr/local/bin:/usr/bin:/bin"
UnsetEnvironment=DECK_SESSION DECK_SESSION_TOKEN DECK_HOST DECK_PORT MESH_SESSION MESH_SESSION_TOKEN MESH_LAUNCH_SETTINGS MESH_ALLOW_NON_LOOPBACK MESH_TRUST_PROXY
Environment="MESH_HOST=127.0.0.1"
Environment="MESH_WHISPER_URL=http://127.0.0.1:8910/audio/transcriptions"
Environment="MESH_WHISPER_LANGUAGE=fr"
`;
const localLines = (fx: Fx) => [`MESH_CONF_DIR=${fx.home}/.config/session-mesh`, `MESH_CACHE_DIR=${fx.home}/.cache/session-mesh`,
  `MESH_RUNTIME_DIR=${fx.root}/runtime`, `PATH=${fx.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`, 'MESH_HOST=127.0.0.1',
  'MESH_WHISPER_URL=http://127.0.0.1:8910/audio/transcriptions', 'MESH_WHISPER_LANGUAGE=fr'];
const moved = (file: string) => `# Moved from ${file} by install.sh (standalone mode to pair mode)`;

function signedIn(fx: Fx, write = true) {
  const conf = path.join(fx.home, '.config/session-mesh');
  if (write) {
    fs.mkdirSync(conf, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(conf, 'token'), 't'.repeat(32) + '\n', {mode: 0o600});
  }
  const info = fs.statSync(path.join(conf, 'token'));
  return {text: fs.readFileSync(path.join(conf, 'token'), 'utf8'), ino: info.ino};
}

// Standalone mode as it was: the drop-in in place, no web.env, no pair unit, nothing started.
function unchanged(fx: Fx, result: ReturnType<typeof run>, file: string, text: string) {
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.ok(!fs.existsSync(webEnv(fx)), 'no web.env');
  assert.ok(!fs.existsSync(backupDir(fx)), 'no backup');
  assert.ok(!present(fx, FRONT) && !present(fx, BACKEND));
  assert.deepEqual(changes(result.calls), []);
  assert.doesNotMatch(result.calls, /daemon-reload/);
}

// Pair mode with the local drop-in moved.
function migrated(fx: Fx, result: ReturnType<typeof run>, file: string, text: string) {
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /moved from standalone mode to pair mode/);
  assert.equal(fs.readFileSync(webEnv(fx), 'utf8'), [moved(file), ...localLines(fx)].join('\n') + '\n');
  assert.equal(mode(webEnv(fx)), 0o600);
  assert.equal(fs.readFileSync(path.join(backupDir(fx), path.basename(file)), 'utf8'), text, 'the drop-in is kept, byte for byte');
  assert.ok(!fs.existsSync(dropinDir(fx)), 'the emptied drop-in directory is removed');
  assert.ok(isRunning(fx, FRONT) && isRunning(fx, BACKEND) && !isRunning(fx, WEB));
  assert.doesNotMatch(unit(fx, WEB), /^EnvironmentFile=/m, 'disabled in pair mode, without the line an older installer refuses');
  for (const name of [FRONT, BACKEND]) {
    assert.match(unit(fx, name), /^UMask=0077$/m);
    assert.match(unit(fx, name), /^EnvironmentFile=-%h\/\.config\/session-mesh\/web\.env$/m);
    assert.match(unit(fx, name), /^Environment="MESH_PORT=7690"$/m);
  }
  const lines = systemctl(result.calls);
  assert.ok(lines.indexOf('systemctl --user daemon-reload') < lines.indexOf(`systemctl --user start ${BACKEND}`), 'systemd reloaded after the move, before the pair starts');
}

describe('install.sh (Linux): drop-ins of session-mesh.service on the move to pair mode', () => {
  test('without a terminal or --migrate-dropins: every line is shown with its destination, then refused before any change', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    const result = run(fx, installed(fx));
    assert.equal(result.status, 1, result.output);
    assert.match(result.stdout, new RegExp(`Drop-ins of session-mesh\\.service \\(pair mode does not read them\\)\\n    ${escape(file)}\\n`));
    assert.match(result.stdout, /      2: UMask=0077\n         -> already set by the pair's units \(UMask=0077\)/);
    for (const line of localLines(fx)) assert.match(result.stdout, new RegExp(`\\n         -> web\\.env: ${escape(line)}\\n`));
    assert.match(result.stdout, /-> DECK_SESSION: already unset by the pair's units\n/);
    assert.match(result.stdout, /-> MESH_SESSION_TOKEN: already unset by the pair's units\n/);
    assert.match(result.stdout, /-> MESH_TRUST_PROXY: not carried; the user manager does not set it now, but the pair's units would inherit it if the manager set it later/);
    assert.match(result.stdout, /-> MESH_LAUNCH_SETTINGS: not carried; the user manager does not set it now/);
    assert.match(result.stdout, new RegExp(`web\\.env: ${escape(webEnv(fx))} \\(created with 7 line\\(s\\)\\)`));
    assert.match(result.stdout, new RegExp(`backup: the drop-in files move to ${escape(backupDir(fx))};`));
    assert.match(result.stderr, /installer: session-mesh\.service has drop-ins that pair mode does not read \(listed above\); the services, their units and current\/ were not changed.*rerun on a terminal and answer yes, or rerun .*install\.sh with --migrate-dropins\./);
    assert.doesNotMatch(result.stderr, /--pair disable/, 'a release install refuses the drop-in in standalone mode too');
    unchanged(fx, result, file, text);
  });

  test('on a terminal, any answer but yes refuses before any change', {skip: !hasScript}, () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    for (const answer of ['n', '', 'yeah']) {
      const result = run(fx, installed(fx), [], {}, {answer});
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /Move these settings and switch to pair mode\? \[y\/N\]/);
      assert.match(result.output, /installer: drop-ins not moved: session-mesh\.service has drop-ins/);
      unchanged(fx, result, file, text);
    }
  });

  test('a yes on a terminal moves the settings to web.env, keeps the drop-in and switches; a rerun asks nothing', {skip: !hasScript}, () => {
    const fx = standalone();
    const secret = signedIn(fx);
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    const result = run(fx, installed(fx), [], {}, {answer: 'y'});
    migrated(fx, result, file, text);
    assert.match(result.output, new RegExp(`drop-ins moved: their settings are in ${escape(webEnv(fx))}, the files are kept in ${escape(backupDir(fx))}`));
    assert.deepEqual(signedIn(fx, false), secret, 'the token is untouched');
    const envBefore = fs.readFileSync(webEnv(fx), 'utf8');
    const again = run(fx, installed(fx));
    assert.equal(again.status, 0, again.output);
    assert.doesNotMatch(again.output, /Drop-ins of/);
    assert.equal(fs.readFileSync(webEnv(fx), 'utf8'), envBefore);
  });

  test('--migrate-dropins moves them without a terminal', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    migrated(fx, run(fx, installed(fx), ['--migrate-dropins']), file, text);
  });

  test('--upgrade checks the drop-ins before downloading; --upgrade --migrate-dropins moves them in the new release', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const refused = run(fx, installed(fx), ['--upgrade']);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.stderr, /session-mesh\.service has drop-ins that pair mode does not read \(listed above\), and the upgrade moves to pair mode; nothing was changed\. .*install\.sh --upgrade with --migrate-dropins/);
    assert.doesNotMatch(refused.calls, /curl .*https:/, 'refused before anything is downloaded');
    assert.equal(current(fx), 'releases/v1.0.0');
    unchanged(fx, refused, file, text);
    const upgrade = run(fx, installed(fx), ['--upgrade', '--migrate-dropins']);
    migrated(fx, upgrade, file, text);
    assert.equal(current(fx), 'releases/v1.1.0');
  });

  test('--upgrade on a terminal: the new release\'s installer asks', {skip: !hasScript}, () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    migrated(fx, run(fx, installed(fx), ['--upgrade'], {}, {answer: 'yes'}), file, text);
    assert.equal(current(fx), 'releases/v1.1.0');
  });

  test('a pair that does not answer: the drop-in and web.env come back, standalone mode runs again with a warning', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    const result = run(fx, installed(fx), ['--migrate-dropins'], {FAKE_FRONT_DOWN: '1'});
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /the drop-ins of session-mesh\.service are back/);
    assert.match(result.output, /this install keeps standalone mode/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.ok(!fs.existsSync(webEnv(fx)) && !fs.existsSync(backupDir(fx)));
    assert.ok(isRunning(fx, WEB) && !present(fx, FRONT) && !present(fx, BACKEND));
    const lines = systemctl(result.calls);
    const pairStart = lines.lastIndexOf(`systemctl --user start ${FRONT}`);
    const back = lines.lastIndexOf(`systemctl --user restart ${WEB}`);
    assert.ok(pairStart >= 0 && back > pairStart, result.calls);
    assert.ok(lines.slice(pairStart, back).includes('systemctl --user daemon-reload'), 'systemd reloaded with the drop-in before standalone mode restarts');
  });

  test('a pair that does not answer restores a web.env that existed byte for byte; with --pair enable the run fails', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    fs.mkdirSync(path.dirname(webEnv(fx)), {recursive: true, mode: 0o700});
    const before = '# mine\nMESH_NODE=/opt/node';
    fs.writeFileSync(webEnv(fx), before, {mode: 0o600});
    const result = run(fx, installed(fx), ['--pair', 'enable', '--migrate-dropins'], {FAKE_FRONT_DOWN: '1'});
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /pair mode \(mesh-web in front of server\.py\) was not kept/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.readFileSync(webEnv(fx), 'utf8'), before);
    assert.ok(isRunning(fx, WEB) && !present(fx, FRONT));
  });

  test('when neither mode answers, the run fails with the drop-in and web.env restored', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    const result = run(fx, installed(fx), ['--migrate-dropins'], {FAKE_WEB_DOWN: '1'});
    assert.equal(result.status, 1, result.output);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.ok(!fs.existsSync(webEnv(fx)));
  });

  test('an existing web.env is appended to, a line already there is not repeated, and a different value is refused', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    fs.mkdirSync(path.dirname(webEnv(fx)), {recursive: true, mode: 0o700});
    fs.writeFileSync(webEnv(fx), '# dictation\nMESH_WHISPER_LANGUAGE=en\n', {mode: 0o600});
    const refused = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.stderr, new RegExp(`${escape(webEnv(fx))} already sets MESH_WHISPER_LANGUAGE to another value than the drop-ins do`));
    assert.doesNotMatch(refused.stderr, /=en|=fr/, 'the values are not printed');
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    const before = "# dictation\nMESH_WHISPER_LANGUAGE='fr'\n";
    fs.writeFileSync(webEnv(fx), before, {mode: 0o600});
    const done = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(done.status, 0, done.output);
    assert.match(done.stdout, /-> already in web\.env: MESH_WHISPER_LANGUAGE=fr/, 'a quoted value is compared unquoted');
    assert.match(done.stdout, /\(6 line\(s\) appended; 1 already there\)/);
    assert.equal(fs.readFileSync(webEnv(fx), 'utf8'), before + [moved(file), ...localLines(fx).slice(0, 6)].join('\n') + '\n');
  });

  // Each setting the pair cannot carry, alone in a drop-in: refused before any change, with the file,
  // the line and the reason, with or without --migrate-dropins.
  const UNCARRIED: [string, number, RegExp][] = [
    ['[Service]\nExecStart=\nExecStart=/opt/other/server\n', 2, /ExecStart= \(sets the web server's command; pair mode runs mesh-web\)/],
    ['[Service]\nPassEnvironment=LANG\n', 2, /PassEnvironment=LANG \(PassEnvironment= is not carried to pair mode\)/],
    ['[Service]\nNice=5\n', 2, /Nice=5 \(Nice= is not carried to pair mode\)/],
    ['[Unit]\nAfter=network-online.target\n', 2, /After=network-online\.target \(\[Unit\] settings are not carried to pair mode\)/],
    ['[Service]\nEnvironment=\n', 2, /Environment= \(an empty Environment= also clears/],
    ['[Service]\nEnvironment="MESH_FRONT=0"\n', 2, /\(MESH_FRONT is set by the pair's units\)/],
    ['[Service]\nEnvironment="MESH_CACHE_DIR=%h/cache"\n', 2, /\(the systemd specifier %h, which the installer does not expand\)/],
    ['[Service]\nEnvironment="A=one\\x20two"\n', 2, /\(a backslash escape, which the installer does not carry\)/],
    ['[Service]\nUMask=0022\n', 2, /UMask=0022 \(the pair's units use UMask=0077\)/],
    ['Environment=A=1\n[Service]\n', 1, /Environment=A=1 \(a setting before any section\)/],
    ['[Service]\nEnvironment="A=1" \\', 2, /\(the file ends inside a continued line\)/],
    ['[Service]\nEnvironment="A=1\n', 2, /\(an unclosed quote\)/],
    ['[Service]\nEnvironment="A=it\'s"\n', 2, /the value of A holds a single quote or a control character, which web\.env cannot carry/],
    ['[Service]\nEnvironment="A=b" "1C=d"\n', 2, /'1C=d' is not NAME=VALUE/],
    ['[Service]\nUnsetEnvironment=A=1\n', 2, /pair units cannot unset a NAME=VALUE pair/],
    ['[Service]\nEnvironment=A=1\nUnsetEnvironment=A\n', 3, /\(the drop-ins both set and unset A\)/],
  ];
  test('a setting the pair cannot carry is refused, listed with its file, line and reason, before any change', () => {
    const fx = standalone();
    for (const [text, line, reason] of UNCARRIED) {
      const file = dropin(fx, 'override.conf', text);
      for (const args of [[], ['--migrate-dropins']]) {
        const result = run(fx, installed(fx), args);
        assert.equal(result.status, 1, `${text}: ${result.output}`);
        assert.match(result.stderr, new RegExp(`cannot be carried to pair mode, whose units take no drop-in:\\n  ${escape(file)}:${line}: `), text);
        assert.match(result.stderr, reason, text);
        assert.match(result.stderr, /--migrate-dropins does not override this refusal\); the services, their units and current\/ were not changed/);
        unchanged(fx, result, file, text);
      }
    }
    // EnvironmentFile= is refused earlier, by the reading of the installed port.
    const text = '[Service]\nEnvironmentFile=/etc/session-mesh.env\n';
    const file = dropin(fx, 'override.conf', text);
    const result = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /override\.conf uses EnvironmentFile=, which the installer does not read/);
    unchanged(fx, result, file, text);
  });

  test('a variable the user manager sets cannot be unset by the pair: refused with the command that fixes it', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    const set = run(fx, installed(fx), ['--migrate-dropins'], {FAKE_MANAGER_ENV: 'LANG=C MESH_TRUST_PROXY=1'});
    assert.equal(set.status, 1, set.output);
    assert.match(set.stderr, /UnsetEnvironment=MESH_TRUST_PROXY \(the user manager sets MESH_TRUST_PROXY and pair units cannot unset it: run systemctl --user unset-environment MESH_TRUST_PROXY, then rerun\)/);
    unchanged(fx, set, file, text);
    const failed = run(fx, installed(fx), ['--migrate-dropins'], {FAKE_MANAGER_ENV: 'fail'});
    assert.equal(failed.status, 1, failed.output);
    assert.match(failed.stderr, /cannot check the user manager's environment/);
  });

  test('two drop-ins, comments and a continued line: the last assignment wins, both files are kept', () => {
    const fx = standalone();
    const first = dropin(fx, '10-a.conf', '[Service]\n# dictation\n; in French\nEnvironment=MESH_WHISPER_LANGUAGE=fr\nEnvironment="A=1" \\\n  "B=2"\n');
    const second = dropin(fx, '20-b.conf', '[Service]\nEnvironment=MESH_WHISPER_LANGUAGE=en FOO=bar "BAZ=two words" \'Q=x\' C="d e"\n');
    const result = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(result.status, 0, result.output);
    assert.match(result.stdout, new RegExp(`      4: Environment=MESH_WHISPER_LANGUAGE=fr\\n         -> replaced by ${escape(second)}:2\\n`));
    assert.match(result.stdout, /      5: Environment="A=1"    "B=2"\n         -> web\.env: A=1\n         -> web\.env: B=2\n/);
    assert.equal(fs.readFileSync(webEnv(fx), 'utf8'),
      [moved(first), moved(second), 'MESH_WHISPER_LANGUAGE=en', 'A=1', 'B=2', 'FOO=bar', "BAZ='two words'", 'Q=x', "C='d e'"].join('\n') + '\n');
    for (const name of ['10-a.conf', '20-b.conf']) assert.ok(fs.existsSync(path.join(backupDir(fx), name)));
  });

  test('a drop-in\'s MESH_PORT becomes the port of every unit, never a line of web.env', () => {
    const fx = standalone();
    dropin(fx, 'port.conf', '[Service]\nEnvironment="MESH_PORT=7711"\n');
    const result = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(result.status, 0, result.output);
    assert.match(result.stdout, /-> the port of every unit \(MESH_PORT=7711\)/);
    for (const name of [WEB, FRONT, BACKEND]) assert.match(unit(fx, name), /^Environment="MESH_PORT=7711"$/m, name);
    assert.ok(!fs.existsSync(webEnv(fx)), 'nothing to write into web.env');
    const again = run(fx, installed(fx));
    assert.equal(again.status, 0, again.output);
    assert.match(again.stdout, /Keeping the installed port 7711/);
  });

  test('a drop-in outside the unit\'s directory, or a symbolic link, is refused; a drop-in for every service is left alone', () => {
    const fx = standalone();
    const elsewhere = path.join(fx.root, 'etc/session-mesh.service.d/site.conf');
    fs.mkdirSync(path.dirname(elsewhere), {recursive: true});
    fs.writeFileSync(elsewhere, '[Service]\nEnvironment=A=1\n');
    const outside = run(fx, installed(fx), ['--migrate-dropins'], {FAKE_EXTRA_DROPINS: elsewhere});
    assert.equal(outside.status, 1, outside.output);
    assert.match(outside.stderr, new RegExp(`${escape(elsewhere)}: a drop-in outside ${escape(dropinDir(fx))}; the installer moves only the drop-ins there`));
    fs.mkdirSync(dropinDir(fx));
    const link = path.join(dropinDir(fx), 'link.conf');
    fs.symlinkSync(elsewhere, link);
    const linked = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(linked.status, 1, linked.output);
    assert.match(linked.stderr, new RegExp(`${escape(link)}: not a regular file of this account \\(a symbolic link is refused\\)`));
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    fs.rmSync(dropinDir(fx), {recursive: true});
    const shared = path.join(fx.root, 'usr/lib/systemd/user/service.d/10-timeout-abort.conf');
    fs.mkdirSync(path.dirname(shared), {recursive: true});
    fs.writeFileSync(shared, '[Service]\nTimeoutStopFailureMode=abort\n');
    const done = run(fx, installed(fx), [], {FAKE_EXTRA_DROPINS: shared});
    assert.equal(done.status, 0, done.output);
    assert.doesNotMatch(done.output, /Drop-ins of/);
    assert.ok(isRunning(fx, FRONT) && fs.existsSync(shared));
  });

  test('--migrate-dropins goes with an install, --upgrade and --pair enable only; without drop-ins it changes nothing more', () => {
    const fx = standalone();
    for (const args of [['--migrate-dropins', '--pair', 'disable'], ['--migrate-dropins', '--rollback'], ['--migrate-dropins', '--uninstall'],
      ['--pair', 'status', '--migrate-dropins'], ['--migrate-dropins', '--migrate-dropins']]) {
      const result = run(fx, installed(fx), args);
      assert.equal(result.status, 2, `${args.join(' ')}: ${result.output}`);
    }
    const plain = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(plain.status, 0, plain.output);
    assert.doesNotMatch(plain.output, /Drop-ins of/);
    assert.ok(isRunning(fx, FRONT) && !fs.existsSync(webEnv(fx)));
  });

  test('files systemd does not read stay in the directory; the next --upgrade takes the unit as the installer\'s own', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    dropin(fx, '10-local-runtime.conf', text);
    dropin(fx, 'old.conf.disabled', '[Service]\nNice=5\n');
    const result = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, new RegExp(`${escape(dropinDir(fx))} still holds files systemd does not read \\(old\\.conf\\.disabled\\); they are left as they are`));
    assert.ok(fs.existsSync(path.join(dropinDir(fx), 'old.conf.disabled')));
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
  });

  test('after a move, --pair disable keeps the moved settings: session-mesh.service reads web.env', () => {
    const fx = standalone();
    const text = localRuntime(fx);
    dropin(fx, '10-local-runtime.conf', text);
    assert.equal(run(fx, installed(fx), ['--migrate-dropins']).status, 0);
    const back = run(fx, installed(fx), ['--pair', 'disable']);
    assert.equal(back.status, 0, back.output);
    assert.ok(isRunning(fx, WEB) && !present(fx, FRONT));
    assert.match(unit(fx, WEB), /^EnvironmentFile=-%h\/\.config\/session-mesh\/web\.env$/m);
    assert.match(unit(fx, WEB), /^UnsetEnvironment=DECK_SESSION DECK_SESSION_TOKEN DECK_HOST DECK_PORT MESH_SESSION MESH_SESSION_TOKEN$/m);
    assert.ok(fs.readFileSync(webEnv(fx), 'utf8').includes(`MESH_CONF_DIR=${fx.home}/.config/session-mesh\n`));
    const rerun = run(fx, installed(fx), ['--pair', 'disable']);
    assert.equal(rerun.status, 0, rerun.output);
    assert.doesNotMatch(rerun.output, /EnvironmentFile=, which the installer does not read/, 'the unit\'s own web.env line is not a user\'s EnvironmentFile=');
  });

  test('%% in a drop-in value is a literal %', () => {
    const fx = standalone();
    dropin(fx, 'pct.conf', '[Service]\nEnvironment="MESH_GREETING=100%%"\n');
    const result = run(fx, installed(fx), ['--migrate-dropins']);
    assert.equal(result.status, 0, result.output);
    assert.match(fs.readFileSync(webEnv(fx), 'utf8'), /^MESH_GREETING=100%$/m);
  });

  test('on a release install, a drop-in\'s MESH_OPAM_SWITCH goes to web.env in both stages of --upgrade', () => {
    const fx = standalone();
    dropin(fx, 'opam.conf', '[Service]\nEnvironment=MESH_OPAM_SWITCH=dev\n');
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const upgrade = run(fx, installed(fx), ['--upgrade', '--migrate-dropins']);
    assert.equal(upgrade.status, 0, upgrade.output);
    assert.equal(current(fx), 'releases/v1.1.0');
    assert.match(upgrade.stdout, /-> web\.env: MESH_OPAM_SWITCH=dev/);
    assert.match(fs.readFileSync(webEnv(fx), 'utf8'), /^MESH_OPAM_SWITCH=dev$/m);
  });

  test('--upgrade answered no on a terminal: the new release\'s installer refuses, naming the way forward', {skip: !hasScript}, () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const result = run(fx, installed(fx), ['--upgrade'], {}, {answer: 'n'});
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, new RegExp(`installer: drop-ins not moved: session-mesh\\.service has drop-ins that pair mode does not read \\(listed above\\); the services, their units and current/ were not changed; release v1\\.1\\.0 stays downloaded .* or rerun ${escape(fx.share)}/current/install\\.sh --upgrade with --migrate-dropins\\.`));
    assert.equal(current(fx), 'releases/v1.0.0');
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  });

  test('a failure while the drop-ins move puts back the files already moved and web.env', () => {
    const fx = standalone({}, {mv: '[[ -n ${FAKE_MV_FAIL:-} && $* == *"$FAKE_MV_FAIL"* && $* == *.pre-pair* ]] && exit 1\nexec /bin/mv "$@"'});
    const first = dropin(fx, '10-a.conf', '[Service]\nEnvironment=A=1\n');
    const second = dropin(fx, '20-b.conf', '[Service]\nEnvironment=B=2\n');
    const unitBefore = unit(fx, WEB);
    publish(fx, 'v1.1.0');
    setLatest(fx, 'v1.1.0');
    const result = run(fx, installed(fx), ['--upgrade', '--migrate-dropins'], {FAKE_MV_FAIL: '20-b.conf'});
    assert.equal(result.status, 1, result.output);
    assert.match(result.stderr, /could not move the drop-ins of session-mesh\.service \(see above\); they and .*web\.env are back as they were, as are current\/ and the unit files, and no service was restarted/);
    assert.ok(fs.existsSync(first) && fs.existsSync(second));
    assert.ok(!fs.existsSync(webEnv(fx)) && !fs.existsSync(backupDir(fx)));
    assert.deepEqual(fs.readdirSync(path.dirname(webEnv(fx))).filter((name) => name.startsWith('.web.env')), [], 'no temporary file left');
    assert.equal(current(fx), 'releases/v1.0.0', 'current/ back on the release it was on');
    assert.equal(unit(fx, WEB), unitBefore, 'session-mesh.service as it was');
    assert.ok(!present(fx, FRONT) && !present(fx, BACKEND), 'the pair units this run wrote are removed');
    assert.ok(!isRunning(fx, FRONT) && isRunning(fx, WEB));
    assert.doesNotMatch(result.calls, /systemctl --user (start|stop|restart) /, 'no service stopped or restarted');
  });

  test('a configuration directory that cannot be written is refused before any change', {skip: process.getuid?.() === 0}, () => {
    const fx = standalone();
    const text = localRuntime(fx);
    const file = dropin(fx, '10-local-runtime.conf', text);
    const conf = path.dirname(webEnv(fx));
    fs.mkdirSync(conf, {recursive: true});
    fs.chmodSync(conf, 0o500);
    try {
      const result = run(fx, installed(fx), ['--migrate-dropins']);
      assert.equal(result.status, 1, result.output);
      assert.match(result.stderr, new RegExp(`cannot write in ${escape(conf)}, where web\\.env goes; the services, their units and current/ were not changed`));
      unchanged(fx, result, file, text);
    } finally {
      fs.chmodSync(conf, 0o700);
    }
  });
});
