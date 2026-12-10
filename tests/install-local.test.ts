// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// install.sh on a machine without Tailscale. The real installer runs
// in an owned temporary HOME, with fake systemctl, curl, loginctl and sudo on a closed PATH:
// nothing reaches the real service manager, network or account.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, test} from 'node:test';
import {copyInstallerScripts} from './install-scripts.ts';
import {linkSystemTools} from './helpers/system-tool.ts';

const SOURCE = process.env.MESH_INSTALL_SOURCE || path.resolve(import.meta.dirname, '..');
const REAL_TOOLS = ['dirname', 'readlink', 'mkdir', 'rm', 'seq', 'sleep', 'grep', 'cat', 'ln', 'mktemp', 'cp', 'mv', 'chmod'];
// The fake manager reports unit files as loaded and active; enablement is explicit per fixture.
const FAKES: Record<string, string> = {
  systemctl: `if [[ $* == "--user is-enabled "* ]]; then
  [[ -f "$HOME/.fixture-enabled/$3" ]] || exit 1; echo enabled; exit 0; fi
if [[ $* == "--user show "* ]]; then
  name=$3; file="$HOME/.config/systemd/user/$3"
  if [[ -f $file ]]; then
    printf '%s\\n' LoadState=loaded ActiveState=active SubState=running "FragmentPath=$file" DropInPaths= NeedDaemonReload=no
  else
    printf '%s\\n' LoadState=not-found ActiveState=inactive SubState=dead FragmentPath= DropInPaths= NeedDaemonReload=no
  fi; exit 0; fi`,
  // A probe of the PTY socket answers like curl: 7 when nothing accepts the connection.
  curl: '[[ $* == *--unix-socket*web-*.sock* ]] && { [[ -z ${FAKE_BACKEND_DOWN:-} ]] && exit 0 || exit 7; }; [[ $* == *--unix-socket* ]] && exit "${FAKE_UNIX_CURL:-7}"; exit 0',
  loginctl: 'printf "Linger=yes\\n"',
  'mesh-web': 'exit 97',
  sudo: 'exit 0',
  // The native PTY host the unit runs; the installer never executes it.
  'mesh-ptyhost': 'exit 97',
};

type Fixture = {root: string; checkout: string; home: string; fakes: string; log: string};
const fixtures: string[] = [];
afterEach(() => { for (const dir of fixtures.splice(0)) fs.rmSync(dir, {recursive: true, force: true}); });

function writeExecutable(file: string, body: string): void {
  fs.writeFileSync(file, `#!/bin/bash\nprintf '%s\\n' "${path.basename(file)} $*" >> "$LOG"\n${body}\n`, {mode: 0o700});
}

function fixture(checkoutName = 'checkout', fakes: Record<string, string> = FAKES): Fixture {
  // Resolved, as the installer resolves the paths it writes into units (macOS: /var and /tmp are links).
  // A long macOS TMPDIR would make the fixture's ptyhost.sock exceed the UNIX socket path limit.
  const scratch = os.tmpdir().length <= 20 ? os.tmpdir() : '/tmp';
  const root = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'mesh-install-')));
  fixtures.push(root);
  const checkout = path.join(root, checkoutName);
  fs.mkdirSync(path.join(checkout, 'bin'), {recursive: true});
  fs.copyFileSync(path.join(SOURCE, 'install.sh'), path.join(checkout, 'install.sh'));
  fs.cpSync(path.join(SOURCE, 'systemd'), path.join(checkout, 'systemd'), {recursive: true});
  copyInstallerScripts(SOURCE, checkout);
  for (const cmd of ['mesh-attach', 'mesh-rename']) fs.writeFileSync(path.join(checkout, 'bin', cmd), '');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'fakes');
  fs.mkdirSync(home, {mode: 0o700});
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, 'runtime'));
  for (const [name, body] of Object.entries(fakes)) writeExecutable(path.join(bin, name), body);
  linkSystemTools(REAL_TOOLS, bin);
  return {root, checkout, home, fakes: bin, log: path.join(root, 'calls.log')};
}

function install(fx: Fixture, args: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync('/bin/bash', [path.join(fx.checkout, 'install.sh'), ...args], {
    env: {HOME: fx.home, USER: 'fixture', PATH: fx.fakes, TMPDIR: fx.root, LC_ALL: 'C',
      XDG_RUNTIME_DIR: path.join(fx.root, 'runtime'), LOG: fx.log, ...env},
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 20000,
  });
  const calls = fs.existsSync(fx.log) ? fs.readFileSync(fx.log, 'utf8') : '';
  return {...result, calls};
}

const withoutHost = (extra: Record<string, string> = {}) => {
  const {'mesh-ptyhost': _host, ...rest} = FAKES;
  return {...rest, ...extra};
};
const re = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isLink = (file: string) => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };
const unit = (fx: Fixture, name: string) => fs.readFileSync(path.join(fx.home, '.config/systemd/user', name), 'utf8');

describe('install.sh: local install without Tailscale', () => {
  for (const {character, explicit} of ['"', "'", '\\', '*', '?', '[']
    .flatMap(character => [false, true].map(explicit => ({character, explicit})))) {
    test(`incompatible mesh-web path ${JSON.stringify(character)} refuses ${explicit ? 'explicit' : 'automatic'} pair install`, () => {
      const fx = fixture();
      const badDir = path.join(fx.root, `front${character}path`);
      fs.mkdirSync(badDir);
      const front = path.join(badDir, 'mesh-web');
      writeExecutable(front, 'exit 97');
      fs.rmSync(path.join(fx.fakes, 'mesh-web'));
      fs.symlinkSync(front, path.join(fx.fakes, 'mesh-web'));
      const run = install(fx, explicit ? ['--pair', 'enable'] : []);
      const units = path.join(fx.home, '.config/systemd/user');
      if (explicit) {
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(run.stderr, /mesh-web executable path contains unsupported quote\/backslash\/glob/);
        assert.ok(!fs.existsSync(path.join(units, 'session-mesh.service')));
        assert.doesNotMatch(run.calls, /^systemctl --user (?:enable|start|daemon-reload)\b/m);
      } else {
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(run.stderr, /mesh-web executable path contains unsupported quote\/backslash\/glob.*no Python server.*pair mode/);
        assert.ok(!fs.existsSync(path.join(units, 'session-mesh.service')));
        assert.ok(!fs.existsSync(path.join(units, 'session-mesh-web.service')));
        assert.ok(!fs.existsSync(path.join(units, 'session-mesh-backend.service')));
        assert.doesNotMatch(run.calls, /^systemctl --user (?:enable|start|daemon-reload)\b/m);
      }
    });
  }

  for (const character of ['"', "'", '\\', '*', '?', '[']) {
    test(`existing pair refuses incompatible mesh-web path ${JSON.stringify(character)} without changes`, () => {
      const systemctl = `if [[ $* == "--user show "* ]]; then
  file="$HOME/.config/systemd/user/$3"
  if [[ -f $file ]]; then
    if [[ -f "$HOME/.fixture-active/$3" ]]; then active=active sub=running; else active=inactive sub=dead; fi
    printf '%s\\n' LoadState=loaded "ActiveState=$active" "SubState=$sub" "FragmentPath=$file" DropInPaths= NeedDaemonReload=no
  else
    printf '%s\\n' LoadState=not-found ActiveState=inactive SubState=dead FragmentPath= DropInPaths= NeedDaemonReload=no
  fi
  exit 0
fi
exit 0`;
      const fx = fixture('checkout', {...FAKES, systemctl});
      const units = path.join(fx.home, '.config/systemd/user');
      fs.mkdirSync(units, {recursive: true});
      const names = ['session-mesh-web.service'];
      const state = path.join(fx.home, '.fixture-active');
      fs.mkdirSync(state);
      for (const name of names) {
        fs.writeFileSync(path.join(units, name), `[Service]\n# ${name} fixture\n`, {mode: 0o600});
        fs.writeFileSync(path.join(state, name), 'running\n');
      }
      const before = names.map(name => {
        const file = path.join(units, name);
        const stat = fs.statSync(file);
        return {text: fs.readFileSync(file, 'utf8'), ino: stat.ino, mode: stat.mode & 0o777};
      });
      const badDir = path.join(fx.root, `front${character}path`);
      fs.mkdirSync(badDir);
      const front = path.join(badDir, 'mesh-web');
      writeExecutable(front, 'exit 97');
      fs.rmSync(path.join(fx.fakes, 'mesh-web'));
      fs.symlinkSync(front, path.join(fx.fakes, 'mesh-web'));
      const run = install(fx);
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.match(run.stderr, /mesh-web executable path contains unsupported quote\/backslash\/glob/);
      for (const name of names) assert.ok(run.calls.includes(`systemctl --user show ${name} `));
      assert.doesNotMatch(run.calls, /^systemctl --user (?:enable|disable|start|stop|restart|daemon-reload)\b/m);
      for (let i = 0; i < names.length; i++) {
        const file = path.join(units, names[i]);
        const stat = fs.statSync(file);
        assert.deepEqual({text: fs.readFileSync(file, 'utf8'), ino: stat.ino, mode: stat.mode & 0o777}, before[i]);
        assert.equal(fs.readFileSync(path.join(state, names[i]), 'utf8'), 'running\n');
      }
    });
  }

  test('an incompatible mesh-web path refuses an existing standalone install without changing it', () => {
    const fx = fixture();
    const units = path.join(fx.home, '.config/systemd/user');
    fs.mkdirSync(units, {recursive: true});
    const python = path.join(fx.root, 'python');
    const server = path.join(fx.checkout, 'server.py');
    writeExecutable(python, 'exit 0');
    fs.writeFileSync(server, '# legacy server fixture\n');
    fs.writeFileSync(path.join(units, 'session-mesh.service'),
      `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n` +
      `[Service]\nExecStart=:"${python}" "${server}"\nEnvironment="MESH_PORT=7711"\nRestart=on-failure\n` +
      `[Install]\nWantedBy=default.target\n`);
    const badDir = path.join(fx.root, 'front"path');
    fs.mkdirSync(badDir);
    const front = path.join(badDir, 'mesh-web');
    writeExecutable(front, 'exit 97');
    fs.rmSync(path.join(fx.fakes, 'mesh-web'));
    fs.symlinkSync(front, path.join(fx.fakes, 'mesh-web'));
    const before = fs.readFileSync(path.join(units, 'session-mesh.service'), 'utf8');
    const rerun = install(fx);
    assert.equal(rerun.status, 1, rerun.stderr + rerun.stdout);
    assert.match(rerun.stderr, /mesh-web executable path contains unsupported quote\/backslash\/glob/);
    assert.equal(fs.readFileSync(path.join(units, 'session-mesh.service'), 'utf8'), before);
    assert.ok(!fs.existsSync(path.join(units, 'session-mesh-web.service')));
    assert.ok(!fs.existsSync(path.join(units, 'session-mesh-backend.service')));
    assert.doesNotMatch(rerun.calls, changes);
  });

  test('a compatible mesh-web path installs the web-only automatic pair', () => {
    const fx = fixture();
    writeExecutable(path.join(fx.fakes, 'mesh-web'), 'exit 97');
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    const units = path.join(fx.home, '.config/systemd/user');
    assert.ok(fs.existsSync(path.join(units, 'session-mesh-web.service')));
    assert.match(unit(fx, 'session-mesh-web.service'),
      new RegExp(`^ExecStart=:"${re(path.join(fx.fakes, 'mesh-web'))}" "${re(path.join(fx.checkout, 'static'))}"$`, 'm'));
    assert.ok(!fs.existsSync(path.join(units, 'session-mesh-backend.service')));
  });

  test('no option, no tailscale: installs on loopback with the native PTY host found on PATH', () => {
    const fx = fixture();
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(run.stdout, /running on 127\.0\.0\.1:7690/);
    assert.match(run.stdout, /URL {6}: http:\/\/127\.0\.0\.1:7690/);
    assert.match(unit(fx, 'session-mesh-web.service'), new RegExp(`^ExecStart=:\"${re(path.join(fx.fakes, 'mesh-web'))}\"`, 'm'));
    assert.ok(!fs.existsSync(path.join(fx.home, '.config/systemd/user/session-mesh.service')));
    assert.match(unit(fx, 'session-mesh-pty.service'), new RegExp(`^ExecStart=:"${re(path.join(fx.fakes, 'mesh-ptyhost'))}"$`, 'm'));
    assert.doesNotMatch(run.calls, /^(tailscale|sudo) /m);
    assert.match(run.calls, /^systemctl --user start session-mesh-pty\.service$/m);
  });

  test('source install runs native mesh-web without invoking Python', () => {
    const fx = fixture('checkout', {...FAKES, python3: 'exit 97'});
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr);
    assert.match(unit(fx, 'session-mesh-web.service'), /mesh-web/);
    assert.doesNotMatch(run.calls, /^python3 /m);
  });

  test('the native web unit receives MESH_OPAM_SWITCH so it can find mesh-board-mcp', () => {
    const fx = fixture();
    const run = install(fx, [], {MESH_OPAM_SWITCH: '/opt/my switch'});
    assert.equal(run.status, 0, run.stderr);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_OPAM_SWITCH=\/opt\/my switch"$/m);
  });

  test('without MESH_OPAM_SWITCH, the current opam switch is recorded in the native web unit', () => {
    const fx = fixture('checkout', {...FAKES, opam: '[[ $* == "switch show" ]] && echo session-mesh'});
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_OPAM_SWITCH=session-mesh"$/m);
  });

  test('a missing curl is named before any change', () => {
    const fakes = {...FAKES};
    delete (fakes as Record<string, string>).curl;
    const fx = fixture('checkout', fakes);
    const run = install(fx);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /missing: curl/);
    assert.ok(!fs.existsSync(path.join(fx.home, '.config')));
    assert.doesNotMatch(run.calls, /^(sudo|systemctl --user (daemon-reload|enable|start|restart))/m);
  });

  test('--ptyhost names the native host the unit runs', () => {
    const fx = fixture('checkout', withoutHost());
    const host = path.join(fx.root, 'elsewhere', 'mesh-ptyhost');
    fs.mkdirSync(path.dirname(host));
    writeExecutable(host, 'exit 97');
    const run = install(fx, ['--ptyhost', host]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(unit(fx, 'session-mesh-pty.service'), new RegExp(`^ExecStart=:"${re(host)}"$`, 'm'));
  });

  test('without mesh-ptyhost on PATH, the bin directory of the opam switch is used', () => {
    const fx = fixture('checkout', withoutHost({opam: '[[ $* == "switch show" ]] && echo sw; [[ $* == "var --switch=sw bin" ]] && echo "$SWITCH_BIN"; exit 0'}));
    const bin = path.join(fx.root, 'switch-bin');
    fs.mkdirSync(bin);
    writeExecutable(path.join(bin, 'mesh-ptyhost'), 'exit 97');
    const run = install(fx, [], {SWITCH_BIN: bin});
    assert.equal(run.status, 0, run.stderr);
    assert.match(unit(fx, 'session-mesh-pty.service'), new RegExp(`^ExecStart=:"${re(path.join(bin, 'mesh-ptyhost'))}"$`, 'm'));
  });

  // A source install points installed command links to the opam switch, replacing the older Python links.
  const switchOpam = '[[ $* == "switch show" ]] && echo sw; [[ $* == "var --switch=sw bin" ]] && echo "$SWITCH_BIN"; exit 0';

  // The agents' state hook: the checkout's bin/mesh-event, else the native one of the opam switch.
  const EVENT_WARNING = /mesh-event is in neither \S+\/bin nor an opam switch: the agents' state hook/;
  test('a source install without mesh-event in the checkout or the opam switch says how to build it', () => {
    const fx = fixture('checkout', {...FAKES, opam: switchOpam});
    const bin = path.join(fx.root, 'switch-bin');
    fs.mkdirSync(bin);
    const run = install(fx, [], {SWITCH_BIN: bin});
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, EVENT_WARNING);
    assert.match(run.stdout, /bash scripts\/bootstrap\.sh --install-only/);
  });

  test('a source install with the native mesh-event in the opam switch, or bin/mesh-event in the checkout, does not warn', () => {
    for (const where of ['switch', 'checkout']) {
      const fx = fixture('checkout', {...FAKES, opam: switchOpam});
      const bin = path.join(fx.root, 'switch-bin');
      fs.mkdirSync(bin);
      writeExecutable(path.join(where === 'switch' ? bin : path.join(fx.checkout, 'bin'), 'mesh-event'), 'exit 0');
      const run = install(fx, [], {SWITCH_BIN: bin});
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stdout, /mesh-event is in neither/, where);
    }
  });

  test('a source install links both native commands from the switch, replacing older Python links', () => {
    const fx = fixture('checkout', {...FAKES, opam: switchOpam});
    const bin = path.join(fx.root, 'switch-bin');
    fs.mkdirSync(bin);
    for (const name of ['mesh-open', 'mesh-logout-all']) {
      fs.writeFileSync(path.join(bin, name), '\x7fELF native ' + name, {mode: 0o755});
      const link = path.join(fx.home, '.local/bin', name);
      fs.mkdirSync(path.dirname(link), {recursive: true});
      fs.symlinkSync(path.join(fx.checkout, 'bin', name), link);
    }
    const run = install(fx, [], {SWITCH_BIN: bin});
    assert.equal(run.status, 0, run.stderr);
    for (const name of ['mesh-open', 'mesh-logout-all']) {
      const link = path.join(fx.home, '.local/bin', name);
      assert.equal(fs.readlinkSync(link), path.join(bin, name));
      assert.equal(fs.readFileSync(link).subarray(0, 4).toString('hex'), '7f454c46');
    }
  });

  test('a source install whose opam switch lacks mesh-logout-all names it, says how to build it, and leaves no link to the Python command', () => {
    const fx = fixture('checkout', {...FAKES, opam: switchOpam});
    const bin = path.join(fx.root, 'switch-bin');
    fs.mkdirSync(bin);
    const link = path.join(fx.home, '.local/bin/mesh-logout-all');
    fs.mkdirSync(path.dirname(link), {recursive: true});
    fs.symlinkSync(path.join(fx.checkout, 'bin', 'mesh-logout-all'), link);
    const run = install(fx, [], {SWITCH_BIN: bin});
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout + run.stderr,
      /mesh-logout-all is not installed: the native program mesh-logout-all is missing from the opam switch '([^']+)'\. Build it with MESH_OPAM_SWITCH='\1' bash scripts\/bootstrap\.sh --install-only/);
    assert.ok(!fs.existsSync(link) && !isLink(link), 'the link to the Python command is gone');
  });

  // The installer replaces only a link to a mesh-logout-all of session-mesh, and removes one only when
  // it no longer resolves (scripts/install-common.sh). A user's link stays, even into a directory that
  // holds programs named like ours.
  const USER_LINKS: Record<string, (root: string) => string> = {
    'a program elsewhere': (root) => path.join(root, 'mine/mesh-logout-all'),
    'a prefix holding mesh-ptyhost and mesh-board-mcp': (root) => {
      fs.mkdirSync(path.join(root, 'prefix/bin'), {recursive: true});
      for (const name of ['mesh-ptyhost', 'mesh-board-mcp']) writeExecutable(path.join(root, 'prefix/bin', name), 'exit 0');
      return path.join(root, 'prefix/bin/mesh-logout-all');
    },
  };
  for (const [label, place] of Object.entries(USER_LINKS)) {
    for (const present of [true, false]) {
      test(`a source install ${present ? 'with' : 'without'} the native program leaves the user's own link to ${label}`, () => {
        const fx = fixture('checkout', {...FAKES, opam: switchOpam});
        const bin = path.join(fx.root, 'switch-bin');
        fs.mkdirSync(bin);
        if (present) fs.writeFileSync(path.join(bin, 'mesh-logout-all'), 'native', {mode: 0o755});
        const mine = place(fx.root);
        const link = path.join(fx.home, '.local/bin/mesh-logout-all');
        for (const file of [mine, link]) fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(mine, 'mine', {mode: 0o755});
        fs.symlinkSync(mine, link);
        const run = install(fx, [], {SWITCH_BIN: bin});
        assert.equal(run.status, 0, run.stderr);
        assert.equal(fs.readlinkSync(link), mine);
        assert.equal(fs.readFileSync(mine, 'utf8'), 'mine');
        assert.match(run.stdout + run.stderr, present ? /was not made by this installer: it is left as it is/
          : /the native program mesh-logout-all is missing from the opam switch[^:]*: \S+ is left as it is/);
      });
    }
  }

  // A link an earlier source install made with another opam switch, where opam installed session_mesh.
  function otherSwitch(root: string, withProgram: boolean): string {
    const prefix = path.join(root, 'other-switch');
    fs.mkdirSync(path.join(prefix, '.opam-switch/install'), {recursive: true});
    fs.mkdirSync(path.join(prefix, 'bin'));
    fs.writeFileSync(path.join(prefix, '.opam-switch/install/session_mesh.install'), '');
    if (withProgram) writeExecutable(path.join(prefix, 'bin/mesh-logout-all'), 'echo other switch');
    return path.join(prefix, 'bin/mesh-logout-all');
  }

  test('a source install replaces a link to the mesh-logout-all of another opam switch', () => {
    const fx = fixture('checkout', {...FAKES, opam: switchOpam});
    const bin = path.join(fx.root, 'switch-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'mesh-logout-all'), 'native', {mode: 0o755});
    const link = path.join(fx.home, '.local/bin/mesh-logout-all');
    fs.mkdirSync(path.dirname(link), {recursive: true});
    fs.symlinkSync(otherSwitch(fx.root, true), link);
    const run = install(fx, [], {SWITCH_BIN: bin});
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readlinkSync(link), path.join(bin, 'mesh-logout-all'));
    assert.doesNotMatch(run.stdout + run.stderr, /was not made by this installer/);
  });

  for (const resolves of [true, false]) {
    test(`a source install without the program ${resolves ? 'keeps a working' : 'removes a dangling'} link to another opam switch`, () => {
      const fx = fixture('checkout', {...FAKES, opam: switchOpam});
      const bin = path.join(fx.root, 'switch-bin');
      fs.mkdirSync(bin);
      const link = path.join(fx.home, '.local/bin/mesh-logout-all');
      const target = otherSwitch(fx.root, resolves);
      fs.mkdirSync(path.dirname(link), {recursive: true});
      fs.symlinkSync(target, link);
      const run = install(fx, [], {SWITCH_BIN: bin});
      assert.equal(run.status, 0, run.stderr);
      if (resolves) {
        assert.equal(fs.readlinkSync(link), target);
        assert.match(run.stdout + run.stderr, /is missing from the opam switch[^:]*: \S+ is left as it is/);
      } else {
        assert.ok(!fs.existsSync(link) && !isLink(link), 'the dangling link is gone');
        assert.match(run.stdout + run.stderr, /mesh-logout-all is not installed/);
      }
    });
  }

  test('without a native host the installer refuses before any change, and says how to get one', () => {
    const fx = fixture('checkout', withoutHost());
    const run = install(fx);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /mesh-ptyhost is missing: build it with bash scripts\/bootstrap\.sh --install-only/);
    assert.match(run.stderr, /rerun with --from-source, or pass --ptyhost .* pass a host you obtained yourself/);
    assert.match(run.stderr, /or install a release instead/);
    assert.ok(!fs.existsSync(path.join(fx.home, '.config')));
    assert.doesNotMatch(run.calls, changes);
  });

  test('--pty-backend no longer exists', () => {
    const fx = fixture();
    const run = install(fx, ['--pty-backend', 'native']);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /usage: [^]*--ptyhost ABSOLUTE_PATH \| --from-source\]/);
    assert.doesNotMatch(run.stdout + run.stderr, /pty-backend/);
  });

  test('requirements.txt names the runtime dependencies', () => {
    const text = fs.readFileSync(path.join(SOURCE, 'requirements.txt'), 'utf8');
    assert.match(text, /^aiohttp\b/m);
  });
});

// A socket file left by a listener that exited without closing it: nothing accepts on it any more.
function staleSocket(file: string): void {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const made = spawnSync(process.execPath, ['-e', 'require("net").createServer().listen(process.argv[1], () => process.exit(0))', file]);
  assert.equal(made.status, 0, String(made.stderr));
  assert.ok(fs.lstatSync(file).isSocket());
}
const endpoint = (fx: Fixture) => path.join(fx.root, 'runtime', 'session-mesh', 'ptyhost.sock');
const changes = /^(sudo|systemctl --user (daemon-reload|enable|start|restart))/m;

describe('install.sh: a PTY socket left after the unit stopped', () => {
  test('a stale socket of this account is removed and the install goes on', () => {
    const fx = fixture();
    staleSocket(endpoint(fx));
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(run.stdout, /removed the stale PTY socket .*nothing answered on it/);
    assert.ok(!fs.existsSync(endpoint(fx)));
    assert.match(run.calls, /^curl --noproxy \* -s -o \/dev\/null --max-time 2 --unix-socket \S+ptyhost\.sock http:\/\/localhost\/$/m);
  });

  test('MESH_RUNTIME_DIR names the socket before XDG_RUNTIME_DIR, as the hosts', () => {
    const fx = fixture();
    const meshRuntime = path.join(fx.root, 'mesh-runtime');
    const meshEndpoint = path.join(meshRuntime, 'session-mesh', 'ptyhost.sock');
    staleSocket(meshEndpoint);
    staleSocket(endpoint(fx));
    const run = install(fx, [], {MESH_RUNTIME_DIR: meshRuntime});
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.ok(!fs.existsSync(meshEndpoint));
    assert.ok(fs.lstatSync(endpoint(fx)).isSocket(), 'the XDG_RUNTIME_DIR socket is not the endpoint');
  });

  test('a socket that answers is kept and the refusal names the remedy', () => {
    const fx = fixture();
    staleSocket(endpoint(fx));
    const run = install(fx, [], {FAKE_UNIX_CURL: '52'});
    assert.equal(run.status, 1);
    assert.match(run.stderr, /something answers on \S+ while session-mesh-pty\.service is not running/);
    assert.match(run.stderr, /systemctl --user status session-mesh-pty\.service.*rm -- '\S+ptyhost\.sock' then run the installer again/);
    assert.ok(fs.lstatSync(endpoint(fx)).isSocket());
    assert.doesNotMatch(run.calls, changes);
  });

  test('a file that is not a socket is never removed; the refusal names the remedy', () => {
    const fx = fixture();
    fs.mkdirSync(path.dirname(endpoint(fx)));
    fs.writeFileSync(endpoint(fx), 'not a socket');
    const run = install(fx);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /not a socket of this account; if no PTY host is running .*rm -- /);
    assert.equal(fs.readFileSync(endpoint(fx), 'utf8'), 'not a socket');
    assert.doesNotMatch(run.calls, /--unix-socket/);
    assert.doesNotMatch(run.calls, changes);
  });

  test('both PTY units let systemd remove the socket directory on stop and survive an OOM kill', () => {
    const text = fs.readFileSync(path.join(SOURCE, 'systemd', 'session-mesh-pty.service.in'), 'utf8');
    for (const line of ['RuntimeDirectory=session-mesh', 'RuntimeDirectoryMode=0700', 'OOMPolicy=continue']) {
      assert.match(text, new RegExp(`^${line}$`, 'm'), line);
    }
  });
});

describe('install.sh: environment checks', () => {
  test('without a systemd user session, the refusal says so first and names sudo', () => {
    const fx = fixture('checkout', {...FAKES, systemctl: 'echo "Failed to connect to bus: No medium found" >&2; exit 1'});
    const run = install(fx);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^installer: session-mesh needs a systemd user session: .*do not use sudo or root/);
    assert.doesNotMatch(run.stderr, /Failed to connect to bus/);
    assert.ok(!fs.existsSync(path.join(fx.home, '.config')));
  });

  test('uninstall without a systemd user session gives the same message', () => {
    const fx = fixture('checkout', {...FAKES, systemctl: 'exit 1'});
    const run = install(fx, ['--uninstall']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /needs a systemd user session/);
  });

  test('Python is not required for a source install', () => {
    const fx = fixture('checkout', {...FAKES, python3: 'exit 97'});
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(unit(fx, 'session-mesh-web.service'), /mesh-web/);
    assert.doesNotMatch(run.calls, /^python3 /m);
  });

  test('the health check bypasses any proxy of the environment', () => {
    const fx = fixture();
    const run = install(fx, [], {http_proxy: 'http://proxy.invalid:3128', HTTP_PROXY: 'http://proxy.invalid:3128'});
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.calls, /^curl --noproxy \* -fs -o \/dev\/null http:\/\/127\.0\.0\.1:7690\/login$/m);
    assert.doesNotMatch(run.calls, /^curl (?!--noproxy)/m);
  });
});

describe('install.sh: rerunning keeps the installed port', () => {
  function installedWith(fx: Fixture, port: string): void {
    const first = install(fx, [], {MESH_PORT: port});
    assert.equal(first.status, 0, first.stderr + first.stdout);
  }

  test('without MESH_PORT, the port of the installed unit is kept', () => {
    const fx = fixture();
    installedWith(fx, '7700');
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Keeping the installed port 7700 \(set MESH_PORT to change it\)/);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_PORT=7700"$/m);
    assert.match(run.calls, /^curl --noproxy \* -fs -o \/dev\/null http:\/\/127\.0\.0\.1:7700\/login$/m);
  });

  test('an explicit MESH_PORT replaces it, with a warning', () => {
    const fx = fixture();
    installedWith(fx, '7700');
    const run = install(fx, [], {MESH_PORT: '7701'});
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /the port changes from 7700 to 7701/);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_PORT=7701"$/m);
  });

  // A port edited by hand: unquoted, or in a drop-in written by `systemctl --user edit`.
  function editedWith(fx: Fixture, file: string, text: string): void {
    const target = path.join(fx.home, '.config/systemd/user', file);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    if (file === 'session-mesh-web.service') {
      if (!fs.existsSync(target)) installedWith(fx, '7690');
      const env = text.split('\n').filter((line) => /^Environment(?:=|File=)/.test(line)).join('\n');
      let current = fs.readFileSync(target, 'utf8').replace(/^Environment=.*\n/gm, '');
      current = current.replace('[Service]\n', `[Service]\n${env}\n`);
      fs.writeFileSync(target, current);
    } else {
      fs.writeFileSync(target, text);
    }
  }

  test('an unquoted hand-edited port is kept, not replaced by 7690', () => {
    const fx = fixture();
    editedWith(fx, 'session-mesh-web.service', '[Service]\nEnvironment=MESH_PORT=7702\n');
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Keeping the installed port 7702/);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_PORT=7702"$/m);
  });

  test('a port drop-in on the native web unit is refused without changing it', () => {
    const fx = fixture();
    installedWith(fx, '7700');
    editedWith(fx, 'session-mesh-web.service.d/override.conf', '[Service]\nEnvironment="MESH_PORT=7703"\n');
    const before = unit(fx, 'session-mesh-web.service');
    const kept = install(fx);
    assert.equal(kept.status, 1, kept.stderr);
    assert.match(kept.stderr, /session-mesh-web\.service is not the unit this installer writes/);
    assert.equal(unit(fx, 'session-mesh-web.service'), before);
    const refused = install(fx, [], {MESH_PORT: '7704'});
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /override\.conf sets MESH_PORT and overrides the installed unit/);
    assert.equal(unit(fx, 'session-mesh-web.service'), before);
  });

  test('a MESH_PORT line the installer cannot read is refused, not replaced by 7690', () => {
    const fx = fixture();
    editedWith(fx, 'session-mesh-web.service', '[Service]\nEnvironment="MESH_HOST=127.0.0.1" "MESH_PORT=7705"\n');
    const run = install(fx);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /sets MESH_PORT to unreadable.*set MESH_PORT to the port to use/);
    assert.match(unit(fx, 'session-mesh-web.service'), /"MESH_PORT=7705"/);
  });

  test('a variable whose name ends with MESH_PORT is not read as the port', () => {
    const fx = fixture();
    editedWith(fx, 'session-mesh-web.service', '[Service]\nEnvironment=FOO_MESH_PORT=7707\n');
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /unreadable/);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_PORT=7690"$/m);
  });

  // systemd: an empty `Environment=` drops every earlier assignment, the unit's included.
  test('an environment-reset drop-in on the native web unit is refused before changes', () => {
    const fx = fixture();
    installedWith(fx, '7700');
    editedWith(fx, 'session-mesh-web.service.d/override.conf', '[Service]\nEnvironment=\n');
    const before = unit(fx, 'session-mesh-web.service');
    const kept = install(fx);
    assert.equal(kept.status, 1, kept.stderr);
    assert.match(kept.stderr, /session-mesh-web\.service is not the unit this installer writes/);
    assert.equal(unit(fx, 'session-mesh-web.service'), before);
    const refused = install(fx, [], {MESH_PORT: '7706'});
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /override\.conf sets MESH_PORT and overrides the installed unit/);
  });

  test('a reset followed by a port in the native web-unit drop-in is refused', () => {
    const fx = fixture();
    installedWith(fx, '7700');
    editedWith(fx, 'session-mesh-web.service.d/override.conf', '[Service]\nEnvironment=\nEnvironment="MESH_PORT=7707"\n');
    const before = unit(fx, 'session-mesh-web.service');
    const run = install(fx);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /session-mesh-web\.service is not the unit this installer writes/);
    assert.equal(unit(fx, 'session-mesh-web.service'), before);
  });

  test('an EnvironmentFile= drop-in on the native web unit is refused before changes', () => {
    const fx = fixture();
    installedWith(fx, '7700');
    editedWith(fx, 'session-mesh-web.service.d/env.conf', '[Service]\nEnvironmentFile=%h/.config/mesh.env\n');
    const before = unit(fx, 'session-mesh-web.service');
    for (const env of [{}, {MESH_PORT: '7700'}]) {
      const run = install(fx, [], env);
      assert.equal(run.status, 1, run.output);
      assert.match(run.stderr, /session-mesh-web\.service is not the unit this installer writes/);
      assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_PORT=7700"$/m);
      assert.equal(unit(fx, 'session-mesh-web.service'), before);
    }
  });
});

describe('install.sh: Python-free Linux migration with legacy drop-ins', () => {
  function legacyDropinFixture(): {fx: Fixture; service: string; dropin: string; webEnv: string; state: string; python: string; server: string} {
    const systemctl = `if [[ $* == "--user show "* ]]; then
  name=$3; file="$HOME/.config/systemd/user/$name"
  if [[ -f $file ]]; then
    dropins=''
    [[ $name != session-mesh.service || ! -f $file.d/override.conf ]] || dropins="$file.d/override.conf"
    printf '%s\\n' LoadState=loaded ActiveState=active SubState=running "FragmentPath=$file" "DropInPaths=$dropins" NeedDaemonReload=no
  else
    printf '%s\\n' LoadState=not-found ActiveState=inactive SubState=dead FragmentPath= DropInPaths= NeedDaemonReload=no
  fi
  exit 0
fi
if [[ $1 == --user && $2 == is-enabled ]]; then echo enabled; exit 0; fi
if [[ $1 == --user && $2 == start && $3 == session-mesh-web.service ]]; then echo pair > "$FAKE_WEB_STATE"; fi
if [[ $1 == --user && $2 == start && $3 == session-mesh.service ]]; then echo standalone > "$FAKE_WEB_STATE"; fi
exit 0`;
    const curl = `[[ $* == *--unix-socket* ]] && exit 7
if [[ -n \${FAKE_FAIL_PAIR:-} && -f \${FAKE_WEB_STATE:-} ]] && [[ $(<"$FAKE_WEB_STATE") == pair ]]; then exit 7; fi
exit 0`;
    const fx = fixture('checkout', {...FAKES, systemctl, curl});
    const units = path.join(fx.home, '.config/systemd/user');
    const service = path.join(units, 'session-mesh.service');
    const dropin = path.join(units, 'session-mesh.service.d/override.conf');
    const webEnv = path.join(fx.home, '.config/session-mesh/web.env');
    const state = path.join(fx.root, 'web-state');
    const python = path.join(fx.root, 'python');
    const server = path.join(fx.checkout, 'server.py');
    fs.writeFileSync(python, '#!/bin/sh\nexit 0\n', {mode: 0o700});
    fs.writeFileSync(server, '# legacy server fixture\n');
    fs.mkdirSync(path.dirname(dropin), {recursive: true});
    fs.writeFileSync(service, `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:"${python}" "${server}"\nEnvironment="MESH_PORT=7711"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`);
    fs.writeFileSync(dropin, '[Service]\nEnvironment=MESH_CONF_DIR=/var/lib/session-mesh\nUMask=0077\n');
    fs.writeFileSync(state, 'standalone\n');
    return {fx, service, dropin, webEnv, state, python, server};
  }

  test('a loaded legacy standalone unit migrates its custom port to the native pair', () => {
    const {fx, service, dropin} = legacyDropinFixture();
    fs.rmSync(dropin);
    const run = install(fx);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(run.stdout, /moved from standalone mode to pair mode/);
    assert.match(run.stdout, /Keeping the installed port 7711/);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_PORT=7711"$/m);
    assert.match(unit(fx, 'session-mesh-web.service'), new RegExp(`^ExecStart=:"${re(path.join(fx.fakes, 'mesh-web'))}"`, 'm'));
    assert.ok(!fs.existsSync(service), 'the standalone Python unit was removed');
    assert.ok(run.calls.includes('curl --noproxy * -fs -o /dev/null http://127.0.0.1:7711/login'));
    assert.doesNotMatch(run.calls, /^python3 /m);
  });

  test('a source checkout carries simple environment and UMask settings into the native pair', () => {
    const {fx, service, dropin, webEnv} = legacyDropinFixture();
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_PORT=7711"$/m);
    assert.match(unit(fx, 'session-mesh-web.service'), /^UMask=0077$/m);
    assert.match(fs.readFileSync(webEnv, 'utf8'), /^MESH_CONF_DIR=\/var\/lib\/session-mesh$/m);
    assert.ok(!fs.existsSync(service));
    assert.ok(!fs.existsSync(dropin));
    assert.equal(fs.readFileSync(path.join(fx.home, '.config/systemd/user/session-mesh.service.d.pre-pair/override.conf'), 'utf8'),
      '[Service]\nEnvironment=MESH_CONF_DIR=/var/lib/session-mesh\nUMask=0077\n');
    assert.match(run.calls, /http:\/\/127\.0\.0\.1:7711\/login/);
  });

  test('a source checkout refuses unsupported drop-in directives before changing anything', () => {
    const {fx, service, dropin, webEnv} = legacyDropinFixture();
    fs.writeFileSync(dropin, '[Service]\nExecStart=/custom/server\n');
    const original = fs.readFileSync(service, 'utf8');
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /unsupported setting.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), original);
    assert.equal(fs.readFileSync(dropin, 'utf8'), '[Service]\nExecStart=/custom/server\n');
    assert.ok(!fs.existsSync(webEnv));
    assert.doesNotMatch(run.calls, changes);
  });

  test('refuses a legacy unit with extra service directives before changing anything', () => {
    const {fx, service, dropin, webEnv} = legacyDropinFixture();
    fs.writeFileSync(service, fs.readFileSync(service, 'utf8').replace('[Service]\n', '[Service]\nExecStartPre=/custom/check\n'));
    const before = fs.readFileSync(service, 'utf8');
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /custom base-unit shape.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), before);
    assert.equal(fs.readFileSync(dropin, 'utf8'), '[Service]\nEnvironment=MESH_CONF_DIR=/var/lib/session-mesh\nUMask=0077\n');
    assert.ok(!fs.existsSync(webEnv));
    assert.doesNotMatch(run.calls, changes);
  });

  test('refuses duplicate ExecStart directives on a legacy-looking unit before changes', () => {
    const {fx, service, dropin, webEnv} = legacyDropinFixture();
    fs.writeFileSync(service, fs.readFileSync(service, 'utf8').replace('ExecStart=:', 'ExecStart=/custom/command\nExecStart=:'));
    const before = fs.readFileSync(service, 'utf8');
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /custom base-unit shape.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), before);
    assert.equal(fs.readFileSync(dropin, 'utf8'), '[Service]\nEnvironment=MESH_CONF_DIR=/var/lib/session-mesh\nUMask=0077\n');
    assert.ok(!fs.existsSync(webEnv));
    assert.doesNotMatch(run.calls, changes);
  });

  test('refuses drop-ins on an unrecognized standalone command before removing its unit', () => {
    const {fx, service, dropin, webEnv} = legacyDropinFixture();
    fs.writeFileSync(service, fs.readFileSync(service, 'utf8').replace(/ExecStart=.*\n/, 'ExecStart=:/usr/bin/node "/custom/server.js"\n'));
    fs.writeFileSync(dropin, '[Service]\nRestartSec=42\n');
    const before = fs.readFileSync(service, 'utf8');
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /base unit is not a known standalone unit.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), before);
    assert.equal(fs.readFileSync(dropin, 'utf8'), '[Service]\nRestartSec=42\n');
    assert.ok(!fs.existsSync(webEnv));
    assert.doesNotMatch(run.calls, changes);
  });

  test('refuses an unrecognized standalone unit without drop-ins before removing it', () => {
    const {fx, service, dropin} = legacyDropinFixture();
    fs.writeFileSync(service, fs.readFileSync(service, 'utf8').replace(/ExecStart=.*\n/, 'ExecStart=:/usr/bin/node "/custom/server.js"\n'));
    fs.rmSync(dropin);
    const before = fs.readFileSync(service, 'utf8');
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /not a known standalone unit written by this installer.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), before);
    assert.ok(!fs.existsSync(dropin));
    assert.doesNotMatch(run.calls, changes);
  });

  test('accepts systemd-quoted percent paths and an opam switch with spaces', () => {
    const {fx, service, dropin, webEnv, python, server} = legacyDropinFixture();
    const quotedPython = path.join(fx.root, 'python%runtime');
    const quotedServerDir = path.join(fx.root, 'old%checkout');
    const quotedServer = path.join(quotedServerDir, 'server.py');
    const switchName = '/opt/my switch';
    const systemdQuote = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
    fs.renameSync(python, quotedPython);
    fs.mkdirSync(quotedServerDir);
    fs.renameSync(server, quotedServer);
    const base = fs.readFileSync(service, 'utf8')
      .replace(`:"${python}" "${server}"`, `:"${systemdQuote(quotedPython)}" "${systemdQuote(quotedServer)}"`)
      .replace('Environment="MESH_PORT=7711"\n', `Environment="MESH_PORT=7711"\nEnvironment="MESH_OPAM_SWITCH=${systemdQuote(switchName)}"\n`);
    fs.writeFileSync(service, base);
    const run = install(fx, ['--migrate-dropins'], {MESH_OPAM_SWITCH: switchName});
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(unit(fx, 'session-mesh-web.service'), /^Environment="MESH_OPAM_SWITCH=\/opt\/my switch"$/m);
    assert.match(fs.readFileSync(webEnv, 'utf8'), /^MESH_CONF_DIR=\/var\/lib\/session-mesh$/m);
    assert.ok(!fs.existsSync(dropin));
  });

  test('refuses migration before mutation when the legacy rollback script is missing', () => {
    const {fx, service, dropin, webEnv, server} = legacyDropinFixture();
    fs.rmSync(server);
    const before = fs.readFileSync(service, 'utf8');
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /interpreter or server\.py is missing.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), before);
    assert.equal(fs.readFileSync(dropin, 'utf8'), '[Service]\nEnvironment=MESH_CONF_DIR=/var/lib/session-mesh\nUMask=0077\n');
    assert.ok(!fs.existsSync(webEnv));
    assert.doesNotMatch(run.calls, changes);
  });

  test('refuses a no-drop-in migration before mutation when the legacy rollback script is missing', () => {
    const {fx, service, dropin, webEnv, server} = legacyDropinFixture();
    fs.rmSync(server);
    fs.rmSync(dropin);
    const before = fs.readFileSync(service, 'utf8');
    const run = install(fx);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /interpreter or server\.py is missing.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), before);
    assert.ok(!fs.existsSync(webEnv));
    assert.doesNotMatch(run.calls, changes);
  });

  test('refuses a release-owned standalone unit before mutation when its rollback script is missing', () => {
    const fx = fixture();
    const units = path.join(fx.home, '.config/systemd/user');
    const service = path.join(units, 'session-mesh.service');
    const current = path.join(fx.home, '.local/share/session-mesh/current');
    const server = path.join(current, 'app/server.py');
    const python = path.join(fx.root, 'python');
    fs.mkdirSync(units, {recursive: true});
    fs.mkdirSync(path.dirname(server), {recursive: true});
    fs.writeFileSync(python, '#!/bin/sh\nexit 0\n', {mode: 0o700});
    const original = `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:\"${python}\" \"${server}\"\nEnvironment=\"MESH_PORT=7690\"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`;
    fs.writeFileSync(service, original);
    const run = install(fx, ['--from-source']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /interpreter or server\.py is missing.*nothing was changed/);
    assert.equal(fs.readFileSync(service, 'utf8'), original);
    assert.doesNotMatch(run.calls, changes);
  });

  test('a failed source switch restores the release symlink before restarting its standalone unit', () => {
    const curl = `[[ $* == *--unix-socket* ]] && exit 7
if [[ $* == *127.0.0.1* ]]; then
  [[ -L $HOME/.local/share/session-mesh/current && -f $HOME/.fixture-old-started ]] && exit 0 || exit 7
fi
exit 0`;
    const systemctl = `if [[ $1 == --user && $2 == start && $3 == session-mesh.service ]]; then
  [[ -L $HOME/.local/share/session-mesh/current ]] || { echo 'old service started before current was restored' >&2; exit 1; }
  : > "$HOME/.fixture-old-started"
fi
${FAKES.systemctl}`;
    const fx = fixture('checkout', {...FAKES, curl, systemctl});
    const units = path.join(fx.home, '.config/systemd/user');
    const service = path.join(units, 'session-mesh.service');
    const share = path.join(fx.home, '.local/share/session-mesh');
    const release = path.join(share, 'releases/v1.0.0');
    const current = path.join(share, 'current');
    const python = path.join(release, 'bin/mesh-python');
    fs.mkdirSync(path.join(release, 'app'), {recursive: true});
    fs.mkdirSync(path.dirname(python), {recursive: true});
    fs.mkdirSync(units, {recursive: true});
    fs.writeFileSync(python, '#!/bin/sh\nexit 0\n', {mode: 0o700});
    fs.writeFileSync(path.join(release, 'app/server.py'), '# old web server\n');
    fs.symlinkSync('releases/v1.0.0', current);
    const original = `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:"${python}" "${current}/app/server.py"\nEnvironment="MESH_PORT=7690"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`;
    fs.writeFileSync(service, original);
    fs.mkdirSync(path.join(fx.home, '.fixture-enabled'), {recursive: true});
    fs.writeFileSync(path.join(fx.home, '.fixture-enabled/session-mesh.service'), 'enabled\n');
    const failed = install(fx, ['--from-source']);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stderr, /previously running standalone service was restored for rollback/);
    assert.equal(fs.readlinkSync(current), 'releases/v1.0.0');
    assert.equal(fs.readFileSync(service, 'utf8'), original);
    assert.ok(!fs.existsSync(path.join(units, 'session-mesh-web.service')));
    assert.ok(fs.existsSync(path.join(fx.home, '.fixture-old-started')), 'the old service started after current was restored');
    assert.match(failed.calls, /systemctl --user start session-mesh.service/);
  });

  test('a failed unit backup leaves an existing web.env and config directories intact', () => {
    const {fx, service, dropin, webEnv} = legacyDropinFixture();
    fs.mkdirSync(path.dirname(webEnv), {recursive: true});
    fs.writeFileSync(webEnv, 'MESH_NODE=preserved\n');
    fs.chmodSync(webEnv, 0o640);
    fs.unlinkSync(path.join(fx.fakes, 'cp'));
    writeExecutable(path.join(fx.fakes, 'cp'), `for arg; do destination=$arg; done
[[ $destination != */unit.before ]] || exit 1
exec /bin/cp "$@"`);
    const beforeUnit = fs.readFileSync(service);
    const beforeDropin = fs.readFileSync(dropin);
    const beforeEnv = fs.readFileSync(webEnv);
    const beforeMode = fs.statSync(webEnv).mode & 0o777;
    const run = install(fx, ['--migrate-dropins']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /cannot back up .*session-mesh\.service; nothing was changed/);
    assert.deepEqual(fs.readFileSync(service), beforeUnit);
    assert.deepEqual(fs.readFileSync(dropin), beforeDropin);
    assert.deepEqual(fs.readFileSync(webEnv), beforeEnv);
    assert.equal(fs.statSync(webEnv).mode & 0o777, beforeMode);
    assert.ok(fs.existsSync(path.dirname(webEnv)));
    assert.ok(fs.existsSync(path.dirname(path.dirname(webEnv))));
    assert.doesNotMatch(run.calls, /^systemctl --user (?:enable|disable|start|stop|restart|daemon-reload)\b/m);
  });

  test('a failed pair start restores the legacy unit, drop-ins and web.env byte for byte', () => {
    const {fx, service, dropin, webEnv, state} = legacyDropinFixture();
    fs.mkdirSync(path.dirname(webEnv), {recursive: true});
    fs.writeFileSync(webEnv, 'MESH_NODE=existing\n');
    fs.chmodSync(webEnv, 0o640);
    const beforeUnit = fs.readFileSync(service);
    const beforeUnitMode = fs.statSync(service).mode & 0o777;
    const beforeDropin = fs.readFileSync(dropin);
    const beforeEnv = fs.readFileSync(webEnv);
    const beforeMode = fs.statSync(webEnv).mode & 0o777;
    const run = install(fx, ['--migrate-dropins'], {FAKE_WEB_STATE: state, FAKE_FAIL_PAIR: '1'});
    assert.equal(run.status, 1);
    assert.match(run.calls, /systemctl --user start session-mesh\.service/);
    assert.match(run.stderr, /previously running standalone service was restored for rollback/);
    assert.deepEqual(fs.readFileSync(service), beforeUnit);
    assert.equal(fs.statSync(service).mode & 0o777, beforeUnitMode);
    assert.deepEqual(fs.readFileSync(dropin), beforeDropin);
    assert.deepEqual(fs.readFileSync(webEnv), beforeEnv);
    assert.equal(fs.statSync(webEnv).mode & 0o777, beforeMode);
    assert.equal(fs.readFileSync(state, 'utf8'), 'standalone\n');
    assert.ok(!fs.existsSync(path.join(fx.home, '.config/systemd/user/session-mesh-web.service')));
  });

  test('refuses before removing or restarting a legacy standalone service with drop-ins', () => {
    const systemctl = `if [[ $* == "--user show "* ]]; then
  name=$3; file="$HOME/.config/systemd/user/$name"
  if [[ $name == session-mesh.service && -f $file ]]; then
    printf '%s\\n' LoadState=loaded ActiveState=active SubState=running "FragmentPath=$file" "DropInPaths=$file.d/override.conf" NeedDaemonReload=no
  else
    printf '%s\\n' LoadState=not-found ActiveState=inactive SubState=dead FragmentPath= DropInPaths= NeedDaemonReload=no
  fi
  exit 0
fi
if [[ $1 == --user && $2 == is-enabled ]]; then echo enabled; exit 0; fi
exit 0`;
    const fx = fixture('checkout', {...FAKES, systemctl});
    const units = path.join(fx.home, '.config/systemd/user');
    const service = path.join(units, 'session-mesh.service');
    const dropin = path.join(units, 'session-mesh.service.d/override.conf');
    const server = path.join(fx.checkout, 'server.py');
    fs.writeFileSync(server, '# legacy server fixture\n');
    fs.mkdirSync(path.dirname(dropin), {recursive: true});
    fs.writeFileSync(service, `[Unit]\nDescription=session-mesh web terminal\nWants=session-mesh-pty.service\nAfter=network.target session-mesh-pty.service\n\n[Service]\nExecStart=:\"/usr/bin/python3\" \"${server}\"\nEnvironment=\"MESH_PORT=7690\"\nRestart=on-failure\nRestartPreventExitStatus=75\n\n[Install]\nWantedBy=default.target\n`);
    fs.writeFileSync(dropin, '[Service]\nUMask=0077\n');
    const before = fs.readFileSync(service, 'utf8');
    const run = install(fx);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /has settings that pair mode does not read; review the migration and rerun with --migrate-dropins/);
    assert.ok(fs.existsSync(service));
    assert.equal(fs.readFileSync(service, 'utf8'), before);
    assert.equal(fs.readFileSync(dropin, 'utf8'), '[Service]\nUMask=0077\n');
    assert.doesNotMatch(run.calls, /^systemctl --user (?:enable|disable|start|stop|restart|daemon-reload)\\b/m);
  });
});
