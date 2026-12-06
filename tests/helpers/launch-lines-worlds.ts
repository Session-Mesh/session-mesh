// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The worlds of tests/launch-lines-native.test.ts: the launch lines and values the tests that drive a real agent
// binary take from the launch helpers probe (MESH_LAUNCH_HELPERS_PROBE, ocaml/launch_helpers/test/lh_probe.ml):
// the OpenCode line (op "opencode", OpenCode's real store with "real_store"), the Pi line (op "pi_line"), the
// VIBE_MCP_SERVERS value (op "vibe_value") and the board bridge sessions are told to use (op "board"). Each world
// is a temporary directory with fake programs; the answers server.py and agentmcp.py gave in the same worlds are
// recorded in tests/fixtures/golden/launch-lines.json, with the world's home as <home>, the world as <world> and
// the checkout as <repo>. The probe pins the random values Python drew from pinned sources (secrets.token_hex,
// tempfile's candidate names) to the same lists.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO = path.resolve(import.meta.dirname, '..', '..');
// The checkout as the probe is given it: a link to it at a path that needs no shell quoting and no URI encoding, so
// that a checkout at any path (one with a space, which the Pi line quotes and OpenCode 1 encodes) reads <repo>.
const SOURCE_TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launch-lines-repo-')));
export const SOURCE = path.join(SOURCE_TOP, 'checkout');
fs.symlinkSync(REPO, SOURCE);
process.on('exit', () => fs.rmSync(SOURCE_TOP, {recursive: true, force: true}));
export const GOLDEN_FILE = path.join(REPO, 'tests', 'fixtures', 'golden', 'launch-lines.json');
export const PORT = '47321';
export const TOKENS = ['0123456789abcdef', 'fedcba9876543210', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb'];
export const NAMES = ['pinned01', 'pinned02', 'pinned03', 'pinned04'];

export type Entry =
  | {path: string; file: string; mode?: number}
  | {path: string; dir: true; mode?: number};

export type World = {
  name: string;
  op: 'opencode' | 'pi_line' | 'vibe_value' | 'board';
  entries?: Entry[];
  installed?: string[];            // programs in bin/ (default: the board bridge, the tracker and mesh-event)
  env?: Record<string, string>;    // added to the process environment ({W} is the world)
  unset?: string[];                // removed from it
  request?: Record<string, unknown>;
};

const at = (root: string, text: string) => text.split('{W}').join(root);
const STUB = '#!/bin/sh\nexit 0\n';
const program = (where: string, version: string): Entry => ({path: where, mode: 0o755,
  file: `#!/bin/sh\nif [ "$1" = "--version" ]; then ${version}; fi\nif [ "$1" = "api" ]; then echo "[]"; fi\nexit 0\n`});
const SID = 'ses_0123456789abcdefABCDEF';
const PI_HEADER = '{"type":"session","version":3,"id":"0b9a1c2e-1111-4222-8333-444455556666","cwd":"/"}\n';

export const WORLDS: World[] = [
  {name: 'opencode: 2.x', op: 'opencode', entries: [program('user/.local/bin/opencode', 'echo 2.3.0')],
    request: {command: 'opencode', cwd: '{W}/work'}},
  {name: 'opencode: 2.x known conversation', op: 'opencode', entries: [program('user/.local/bin/opencode', 'echo 2.3.0')],
    request: {command: `opencode --session ${SID}`, cwd: '{W}/work', sessions: [SID]}},
  {name: 'opencode: 2.x unknown conversation, real store', op: 'opencode', entries: [program('user/.local/bin/opencode', 'echo 2.3.0')],
    request: {command: 'opencode --session ses_doesnotexist0000000000', cwd: '{W}/work', real_store: true}},
  {name: 'opencode: 1.x', op: 'opencode', entries: [program('user/.local/bin/opencode', 'echo "opencode 1.4.2"')],
    request: {command: "opencode --model 'a b'", cwd: '{W}/work'}},

  {name: 'pi: new conversation', op: 'pi_line', entries: [program('user/.local/bin/pi', 'echo 1.4.0')],
    request: {command: 'pi --print hi'}},
  {name: 'pi: profile, its own transcript', op: 'pi_line',
    entries: [program('user/.local/bin/pi', 'echo 1.4.0'), {path: 'user/hist/a.jsonl', file: PI_HEADER}],
    request: {command: 'pi --session {W}/user/hist/a.jsonl hi', session_dir: '{W}/user/hist'}},
  {name: 'pi: profile, a transcript outside it', op: 'pi_line',
    entries: [program('user/.local/bin/pi', 'echo 1.4.0'), {path: 'user/other/a.jsonl', file: '{}\n'}, {path: 'user/hist', dir: true}],
    request: {command: 'pi --session {W}/user/other/a.jsonl hi', session_dir: '{W}/user/hist'}},
  {name: 'pi: profile, competing option', op: 'pi_line', entries: [program('user/.local/bin/pi', 'echo 1.4.0')],
    request: {command: 'pi --continue', session_dir: '{W}/user/hist'}},
  {name: 'pi: no bridge', op: 'pi_line', installed: [], entries: [program('user/.local/bin/pi', 'echo 1.4.0')],
    request: {command: 'pi'}},

  {name: 'vibe: plain', op: 'vibe_value', request: {cwd: '{W}/work'}},
  {name: 'vibe: board only', op: 'vibe_value', installed: ['mesh-board-mcp'], request: {cwd: '{W}/work'}},
  {name: 'vibe: user and project limits', op: 'vibe_value', env: {VIBE_HOME: '{W}/vh'}, request: {cwd: '{W}/work'}, entries: [
    {path: 'vh/config.toml', file: '[[mcp_servers]]\nname = "mesh-board"\ntransport = "stdio"\ncommand = "/bin/false"\n'
      + 'disabled_tools = ["agent_message_send", "agent_message_reply"]\n\n[[mcp_servers]]\nname = "mine"\ntransport = "stdio"\ncommand = "/bin/true"\n'},
    {path: 'work/.vibe/config.toml', file: '[[mcp_servers]]\nname = "mesh-board"\ntransport = "stdio"\ncommand = "x"\ndisabled = true\n'}]},
  {name: 'vibe: no bridge', op: 'vibe_value', installed: ['work-mcp'], request: {cwd: '{W}/work'}},

  {name: 'board: MESH_BIN_DIR', op: 'board'},
  {name: 'board: MESH_BIN_DIR not normalised', op: 'board', env: {MESH_BIN_DIR: '{W}/bin/../bin/'}},
  {name: 'board: switch by name', op: 'board', unset: ['MESH_BIN_DIR'], env: {MESH_OPAM_SWITCH: 'sw', OPAMROOT: '{W}/opam'}},
  {name: 'board: switch directory with bin', op: 'board', unset: ['MESH_BIN_DIR'], env: {MESH_OPAM_SWITCH: '{W}/sw'},
    entries: [{path: 'sw/bin', dir: true}]},
  {name: 'board: switch directory with _opam', op: 'board', unset: ['MESH_BIN_DIR'], env: {MESH_OPAM_SWITCH: '{W}/sw'},
    entries: [{path: 'sw/bin', dir: true}, {path: 'sw/_opam/bin', dir: true}]},
  {name: 'board: opam environment', op: 'board', unset: ['MESH_BIN_DIR'], env: {OPAM_SWITCH_PREFIX: '{W}/prefix'}},
  {name: 'board: nothing set', op: 'board', unset: ['MESH_BIN_DIR']},
];

/** Builds [world] at [root] (a real path, removed first) and returns the process environment. */
export function build(root: string, world: World): Record<string, string> {
  fs.rmSync(root, {recursive: true, force: true});
  for (const dir of ['conf', 'user', 'bin', 'run', 'work']) fs.mkdirSync(path.join(root, dir), {recursive: true});
  fs.mkdirSync(path.join(root, 'run', 'session-mesh'), {mode: 0o700});
  fs.chmodSync(path.join(root, 'run'), 0o700);
  fs.chmodSync(path.join(root, 'conf'), 0o700);
  for (const name of world.installed ?? ['mesh-board-mcp', 'work-mcp', 'mesh-event'])
    fs.writeFileSync(path.join(root, 'bin', name), STUB, {mode: 0o755});
  for (const entry of world.entries ?? []) {
    const target = path.join(root, entry.path);
    if ('dir' in entry) {
      fs.mkdirSync(target, {recursive: true});
    } else {
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, at(root, entry.file), {mode: entry.mode ?? 0o644});
    }
  }
  const env: Record<string, string> = {
    HOME: path.join(root, 'user'), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8',
    MESH_CONF_DIR: path.join(root, 'conf'), MESH_PORT: PORT, MESH_BIN_DIR: path.join(root, 'bin'),
    MESH_RUNTIME_DIR: path.join(root, 'run'),
  };
  for (const [k, v] of Object.entries(world.env ?? {})) env[k] = at(root, v);
  for (const k of world.unset ?? []) delete env[k];
  return env;
}

/** The probe's request for [world] built at [root]. */
export function request(root: string, world: World): string {
  return JSON.stringify({
    op: world.op, source_dir: SOURCE, conf_dir: path.join(root, 'conf'), port: PORT,
    pty_socket: path.join(root, 'run', 'session-mesh', 'ptyhost.sock'), linux: process.platform === 'linux',
    tokens: TOKENS, names: NAMES, sessions: [], env: null,
    ...JSON.parse(at(root, JSON.stringify(world.request ?? {}))),
  });
}

/** An answer with the world's paths and the checkout as placeholders: the checkout as given (SOURCE), or resolved
 * (REPO, where the probe resolves the source directory, as the board bridge of a bare checkout). */
export function hide(answer: unknown, root: string): unknown {
  const text = JSON.stringify(answer).split(path.join(root, 'user')).join('<home>').split(root).join('<world>')
    .split(SOURCE).join('<repo>').split(REPO).join('<repo>');
  return JSON.parse(text);
}
