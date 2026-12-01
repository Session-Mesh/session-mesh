// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The launch helpers of POST /api/new against their OCaml port (ocaml/launch_helpers): server._mesh_reach_env,
// _pi_runtime, _opencode_command, _gemini_command, _copilot_command and _prepare_vibe, run by the real server.py
// (imported by a fresh `python3 -I` per world) and by the probe ocaml/launch_helpers/test/lh_probe.exe
// (MESH_LAUNCH_HELPERS_PROBE, tests/native-probes.txt) on the same world: the same files at the same absolute
// paths, the same process environment, the same fake programs (pi, opencode, mesh-platform, which log their
// argv, working directory and environment into the world), the same bridges and hook programs installed or not.
// Compared: the answer (line and notice, runtime, status and text) and the whole world afterwards (every path,
// its type, permission bits, link target and bytes, the fake programs' logs included).
//
// The world is built, Python runs, the world is read; then it is removed, built again at the same place, the
// probe runs, the world is read. Both sides pin the same random values: secrets.token_hex (the Vibe launch id,
// the OpenCode route socket) and tempfile's candidate names (the Pi overlay, Gemini's temporary settings file).
// discover.opencode_session_exists (OpenCode's sqlite store, not part of this port) is pinned to a list of known
// conversations on both sides. server.py imports write conf/token and conf/cookie-generation: these two are
// left out of the comparison.
//
// Declared deviations, normalised before the comparison:
// - Gemini's "settings.json could not be read as JSON (<reason>)": the reason is the decoder's own message
//   (Python's json module and Yojson word their errors differently); the refusal and its text up to the
//   reason are compared.
// - A crash (an exception that is not an HTTP error: aiohttp's 500) is compared as a crash, not by its text.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {nativeProbe} from './native-probe.ts';

const REPO = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
const PROBE = nativeProbe('MESH_LAUNCH_HELPERS_PROBE');
const PYTHON = process.env.MESH_PYTHON || 'python3';
const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-lh-')));
after(() => { unlock(TOP); fs.rmSync(TOP, {recursive: true, force: true}); });

const DRIVER = `
import asyncio, json, sys, tempfile, secrets
sys.path.insert(0, ${JSON.stringify(REPO)})
req = json.loads(sys.stdin.read())
import server, discover
from aiohttp import web
tokens = list(req["tokens"])
secrets.token_hex = lambda n=None: tokens.pop(0)
names = iter(req["names"])
tempfile._get_candidate_names = lambda: names
known = set(req["sessions"])
discover.opencode_session_exists = lambda sid, environ=None: sid in known
env = dict(req["env"]) if req.get("env") is not None else None

async def call():
    op = req["op"]
    if op == "reach":
        return [list(item) for item in server._mesh_reach_env().items()]
    if op == "pi":
        executable, overlay = await server._pi_runtime(env)
        return [executable, str(overlay)]
    if op == "opencode":
        for _ in range(req.get("rounds", 1)):
            line, notice = await server._opencode_command(
                req["command"], req.get("cwd") or "/", env, fresh=req.get("fresh", False),
                require_v2=req.get("require_v2", False), profile=req.get("profile"),
                require_lock=req.get("require_lock", False))
        return [line, notice]
    if op == "gemini":
        return await server._gemini_command(req["command"])
    if op == "copilot":
        return server._copilot_command(req["command"])
    if op == "vibe":
        launch = await server._prepare_vibe(req["command"], req["cwd"])
        return [launch.command, launch.hooks]
    raise SystemExit("unknown op")

try:
    out = {"ok": asyncio.run(call())}
except server.GeminiSettingsRefused as exc:
    out = {"status": exc.status, "text": exc.text, "gemini": True}
except web.HTTPException as exc:
    out = {"status": exc.status, "text": exc.text}
except Exception as exc:
    out = {"crash": type(exc).__name__}
print(json.dumps(out))
`;

type Entry =
  | {path: string; file: string | Buffer; mode?: number}
  | {path: string; dir: true; mode?: number}
  | {path: string; link: string};

type World = {
  name: string;
  op: 'reach' | 'pi' | 'opencode' | 'gemini' | 'copilot' | 'vibe';
  entries?: Entry[];
  installed?: string[];      // programs in bin/ (default: the board bridge, the tracker and mesh-event)
  env?: Record<string, string>;
  launchEnv?: Record<string, string>;   // the environ given to _pi_runtime / _opencode_command
  request?: Record<string, unknown>;
  modes?: [string, number][];           // chmod after the build
};

// {W} in any text is the world's root.
const at = (root: string, text: string) => text.split('{W}').join(root);

function script(name: string, body: string): string {
  return `#!/bin/sh\n{ printf 'argv:'; printf ' [%s]' "$@"; printf '\\ncwd: %s\\n' "$PWD"; env | LC_ALL=C sort; } >> {W}/log/${name}.log\n${body}\n`;
}

const STUB = '#!/bin/sh\nexit 0\n';
const DEFAULT_INSTALLED = ['mesh-board-mcp', 'work-mcp', 'mesh-event'];

function unlock(dir: string) {
  let info: fs.Stats;
  try { info = fs.lstatSync(dir); } catch { return; }
  if (!info.isDirectory()) return;
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) unlock(path.join(dir, name));
}

function build(root: string, world: World, port: number) {
  if (fs.existsSync(root)) { unlock(root); fs.rmSync(root, {recursive: true, force: true}); }
  for (const dir of ['conf', 'home', 'bin', 'log', 'run', 'work', 'path']) fs.mkdirSync(path.join(root, dir), {recursive: true});
  fs.mkdirSync(path.join(root, 'run', 'session-mesh'), {mode: 0o700});
  fs.chmodSync(path.join(root, 'run'), 0o700);
  fs.chmodSync(path.join(root, 'conf'), 0o700);   // what importing server.py makes it
  for (const program of world.installed ?? DEFAULT_INSTALLED) {
    fs.writeFileSync(path.join(root, 'bin', program), STUB, {mode: 0o755});
  }
  for (const entry of world.entries ?? []) {
    const target = path.join(root, at(root, entry.path));
    fs.mkdirSync(path.dirname(target), {recursive: true});
    if ('file' in entry) {
      fs.writeFileSync(target, typeof entry.file === 'string' ? at(root, entry.file) : entry.file);
      fs.chmodSync(target, entry.mode ?? 0o644);
    } else if ('dir' in entry) {
      fs.mkdirSync(target, {recursive: true});
      if (entry.mode !== undefined) fs.chmodSync(target, entry.mode);
    } else {
      fs.symlinkSync(at(root, entry.link), target);
    }
  }
  for (const [p, mode] of world.modes ?? []) fs.chmodSync(path.join(root, p), mode);
  const env: Record<string, string> = {
    HOME: path.join(root, 'home'), PATH: `${path.join(root, 'path')}:/usr/bin:/bin`, LANG: 'C.UTF-8',
    MESH_CONF_DIR: path.join(root, 'conf'), MESH_PORT: String(port), MESH_BIN_DIR: path.join(root, 'bin'),
    MESH_RUNTIME_DIR: path.join(root, 'run'),
  };
  for (const [k, v] of Object.entries(world.env ?? {})) env[k] = at(root, v);
  return env;
}

type Node = {type: string; mode: number; data?: string};

function snapshot(root: string): Record<string, Node> {
  const out: Record<string, Node> = {};
  const skip = new Set(['conf/token', 'conf/cookie-generation']);
  const walk = (rel: string) => {
    const full = path.join(root, rel);
    const info = fs.lstatSync(full);
    const mode = info.mode & 0o7777;
    if (info.isSymbolicLink()) { out[rel] = {type: 'link', mode: 0, data: fs.readlinkSync(full)}; return; }
    if (info.isDirectory()) {
      out[rel || '.'] = {type: 'dir', mode};
      const readable = (mode & 0o500) === 0o500;
      if (!readable) fs.chmodSync(full, mode | 0o500);
      for (const name of fs.readdirSync(full).sort()) {
        const child = rel ? `${rel}/${name}` : name;
        if (!skip.has(child)) walk(child);
      }
      if (!readable) fs.chmodSync(full, mode);
      return;
    }
    if (info.isFile()) {
      const readable = (mode & 0o400) !== 0;
      if (!readable) fs.chmodSync(full, mode | 0o400);
      out[rel] = {type: 'file', mode, data: fs.readFileSync(full).toString('latin1')};
      if (!readable) fs.chmodSync(full, mode);
      return;
    }
    out[rel] = {type: 'other', mode};
  };
  walk('');
  return out;
}

function run(program: string, args: string[], env: Record<string, string>, cwd: string, input: string) {
  return new Promise<{status: number | null; stdout: string; stderr: string}>((resolve, reject) => {
    const child = spawn(program, args, {env, cwd});
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({status, stdout, stderr}));
    child.stdin.end(input);
  });
}

function normalise(answer: Record<string, unknown>) {
  if ('crash' in answer) return {crash: true};
  if (typeof answer.text === 'string') {
    return {...answer, text: answer.text.replace(/(could not be read as JSON) \(.*\)$/s, '$1 (<reason>)')
      .replace(/(\[Errno 21\] Is a directory): \d+$/, '$1: <descriptor>')};
  }
  return answer;
}

async function compare(world: World, index: number, port: number) {
  const root = path.join(TOP, `w${index}`);
  const base = {
    op: world.op, source_dir: REPO, conf_dir: path.join(root, 'conf'), port: String(port),
    pty_socket: '', linux: process.platform === 'linux',
    tokens: ['0123456789abcdef', 'fedcba9876543210', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb'],
    names: ['pinned01', 'pinned02', 'pinned03', 'pinned04'], sessions: [] as string[],
    env: null as unknown,
  };
  const request = (root_: string) => {
    const r: Record<string, unknown> = {...base, ...JSON.parse(at(root_, JSON.stringify(world.request ?? {})))};
    if (world.launchEnv) r.env = Object.entries(world.launchEnv).map(([k, v]) => [k, at(root_, v)]);
    return JSON.stringify(r);
  };
  const cwd = path.join(root, 'work');
  let env = build(root, world, port);
  base.pty_socket = path.join(env.MESH_RUNTIME_DIR, 'session-mesh', 'ptyhost.sock');
  const py = await run(PYTHON, ['-I', '-c', DRIVER], env, cwd, request(root));
  assert.equal(py.status, 0, `${world.name}: python failed: ${py.stderr}`);
  const pyTree = snapshot(root);
  env = build(root, world, port);
  const ml = await run(PROBE, [], env, cwd, request(root));
  assert.equal(ml.status, 0, `${world.name}: probe failed: ${ml.stderr}`);
  const mlTree = snapshot(root);
  const pyAnswer = normalise(JSON.parse(py.stdout));
  const mlAnswer = normalise(JSON.parse(ml.stdout));
  return {world, pyAnswer, mlAnswer, pyTree, mlTree};
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

// ---- Fake programs ----

const pi = (body: string): Entry => ({path: 'home/.local/bin/pi', file: script('pi', body), mode: 0o755});
const opencode = (version: string, api = 'echo "[]"', at_ = 'home/.local/bin/opencode'): Entry => ({
  path: at_, mode: 0o755,
  file: script('opencode', `if [ "$1" = "--version" ]; then ${version}; fi\nif [ "$1" = "api" ]; then ${api}; fi`),
});
const platform = (body: string): Entry => ({path: 'bin/mesh-platform', file: script('mesh-platform', body), mode: 0o755});
const SID = 'ses_0123456789abcdefABCDEF';
const sources = (servers: Record<string, unknown>) => `cat <<'EOF'\n${JSON.stringify([{info: {}}, {info: {mcp: {servers}}}])}\nEOF`;

const WORLDS: World[] = [
  // _mesh_reach_env
  {name: 'reach: conf dir and port', op: 'reach'},
  {name: 'reach: absolute trace files', op: 'reach', env: {MESH_MCP_TRACE_JOURNAL: '{W}/trace.jsonl', MESH_MCP_TRACE_PLUGIN: '/x/p'}},
  {name: 'reach: relative and empty trace files', op: 'reach', env: {MESH_MCP_TRACE_JOURNAL: 'rel/trace', MESH_MCP_TRACE_PLUGIN: ''}},

  // _pi_runtime
  {name: 'pi: not found', op: 'pi'},
  {name: 'pi: 1.4.0, new agent directory', op: 'pi', entries: [pi('echo v1.4.0')]},
  {name: 'pi: tracker not installed', op: 'pi', installed: ['mesh-board-mcp'], entries: [pi('echo 1.3.0')]},
  {name: 'pi: board bridge not installed', op: 'pi', installed: ['work-mcp'], entries: [pi('echo 1.3.0')]},
  {name: 'pi: too old', op: 'pi', entries: [pi('echo 1.2.99')]},
  {name: 'pi: much newer', op: 'pi', entries: [pi('echo "  10.0.0 "')]},
  {name: 'pi: leading zero', op: 'pi', entries: [pi('echo 01.3.0')]},
  {name: 'pi: unknown version text', op: 'pi', entries: [pi('echo pi version 2')]},
  {name: 'pi: version fails', op: 'pi', entries: [pi('exit 3')]},
  {name: 'pi: version not UTF-8', op: 'pi', entries: [pi("printf '\\377\\n'")]},
  {name: 'pi: found on PATH, relative entry', op: 'pi', env: {PATH: 'rel:{W}/path:/usr/bin:/bin'},
    entries: [{path: 'path/pi', file: script('pi', 'echo 1.5.0'), mode: 0o755}, {path: 'work/rel/pi', dir: true}]},
  {name: 'pi: user servers kept, board turned off kept', op: 'pi', entries: [pi('echo 1.3.0'),
    {path: 'home/.pi/agent/mcp.json', file: JSON.stringify({theme: 'dark', mcpServers: {mine: {command: 'x'}, 'mesh-board': {enabled: false, command: 'old'}}, extra: [1.5, 1e16, 'é']})},
    {path: 'home/.pi/agent/settings.json', file: '{}'}, {path: 'home/.pi/agent/sessions/a.jsonl', file: 'x'},
    {path: 'home/.pi/agent/skills', dir: true}, {path: 'home/.pi/agent/link', link: '/nowhere'}]},
  {name: 'pi: repeated keys and NaN', op: 'pi', entries: [pi('echo 1.3.0'),
    {path: 'home/.pi/agent/mcp.json', file: '{"a": 1, "mcpServers": {"mesh-work": {"enabled": true}}, "a": NaN, "b": 12345678901234567890123}'}]},
  {name: 'pi: invalid JSON', op: 'pi', entries: [pi('echo 1.3.0'), {path: 'home/.pi/agent/mcp.json', file: '{"a":'}]},
  {name: 'pi: not UTF-8', op: 'pi', entries: [pi('echo 1.3.0'), {path: 'home/.pi/agent/mcp.json', file: Buffer.from([0x7b, 0xff, 0x7d])}]},
  {name: 'pi: a list', op: 'pi', entries: [pi('echo 1.3.0'), {path: 'home/.pi/agent/mcp.json', file: '[]'}]},
  {name: 'pi: mcpServers not an object', op: 'pi', entries: [pi('echo 1.3.0'), {path: 'home/.pi/agent/mcp.json', file: '{"mcpServers": []}'}]},
  {name: 'pi: mcp.json is a directory', op: 'pi', entries: [pi('echo 1.3.0'), {path: 'home/.pi/agent/mcp.json', dir: true}]},
  {name: 'pi: selected agent directory with ~', op: 'pi', launchEnv: {HOME: '{W}/home', PATH: '/usr/bin:/bin', PI_CODING_AGENT_DIR: '~/profile/agent'},
    entries: [pi('echo 1.3.0'), {path: 'home/profile/agent/auth.json', file: '{}'}]},
  {name: 'pi: launch environment without HOME', op: 'pi', launchEnv: {PATH: '{W}/path:/usr/bin', HOME: ''},
    entries: [{path: 'path/pi', file: script('pi', 'echo 1.3.0'), mode: 0o755}]},
  {name: 'pi: overlay directory not writable', op: 'pi', entries: [pi('echo 1.3.0'), {path: 'conf/pi-agent-overlays', dir: true, mode: 0o500}]},

  // _opencode_command
  {name: 'opencode: not found', op: 'opencode', request: {command: 'opencode --model x'}},
  {name: 'opencode: not found, resume refused', op: 'opencode', request: {command: `opencode --session ${SID}`}},
  {name: 'opencode: version fails', op: 'opencode', entries: [opencode('exit 1')], request: {command: 'opencode'}},
  {name: 'opencode: version fails, continue refused', op: 'opencode', entries: [opencode('exit 1')], request: {command: 'opencode -c'}},
  {name: 'opencode: major 3', op: 'opencode', entries: [opencode('echo 3.0.1')], request: {command: 'opencode run "a b"'}},
  {name: 'opencode: major 3, fork refused', op: 'opencode', entries: [opencode('echo 3.0.1')], request: {command: 'opencode --fork=x'}},
  {name: 'opencode: 1.x', op: 'opencode', entries: [opencode('echo "opencode 1.4.2"')], request: {command: "opencode --model 'a b'"}},
  {name: 'opencode: 1.x on PATH, no bridge', op: 'opencode', installed: [], entries: [opencode('echo v1.0.0-beta.1', 'true', 'path/opencode')], request: {command: 'opencode'}},
  {name: 'opencode: 1.x, trace journal', op: 'opencode', env: {MESH_MCP_TRACE_JOURNAL: '{W}/t.jsonl'}, entries: [opencode('echo 1.2.3')], request: {command: 'opencode'}},
  {name: 'opencode: 1.x in ~/.opencode/bin, other word', op: 'opencode', entries: [opencode('echo 1.2.3', 'true', 'home/.opencode/bin/opencode')], request: {command: '/usr/local/bin/opencode -m x'}},
  {name: 'opencode: 2.x fresh', op: 'opencode', entries: [opencode('echo 2.3.0')], request: {command: 'opencode', fresh: true}},
  {name: 'opencode: 2.x, version cached', op: 'opencode', entries: [opencode('echo 2.3.0')], request: {command: 'opencode', rounds: 2}},
  {name: 'opencode: 2.x known conversation', op: 'opencode', entries: [opencode('echo 2.3.0', sources({'mesh-board': {disabled: true}}))],
    env: {XDG_DATA_HOME: '{W}/xdg', OPENCODE_X: '1', OPENCODE_DISABLE_AUTOUPDATE: '0'},
    request: {command: `opencode --session ${SID} --prompt hi`, sessions: [SID], cwd: '{W}/work'}},
  {name: 'opencode: 2.x unknown conversation', op: 'opencode', entries: [opencode('echo 2.3.0')], request: {command: `opencode -s ${SID}`}},
  {name: 'opencode: 2.x two selectors', op: 'opencode', entries: [opencode('echo 2.3.0')], request: {command: `opencode -s ${SID} --session=${SID}`, sessions: [SID]}},
  {name: 'opencode: 2.x refused option', op: 'opencode', entries: [opencode('echo 2.3.0')], request: {command: 'opencode --no-such-option'}},
  {name: 'opencode: 2.x configuration unreadable', op: 'opencode', entries: [opencode('echo 2.3.0', 'exit 1')], request: {command: 'opencode', cwd: '{W}/work'}},
  {name: 'opencode: 2.x configuration not a list', op: 'opencode', entries: [opencode('echo 2.3.0', 'echo "{}"')], request: {command: 'opencode', cwd: '{W}/work'}},
  {name: 'opencode: 2.x tracker disabled, repeated key', op: 'opencode',
    entries: [opencode('echo 2.3.0', `echo '[{"info":{"mcp":{"servers":{"mesh-work":{"disabled":false},"mesh-work":{"disabled":true}}}}}]'`)],
    request: {command: 'opencode', cwd: '{W}/work dir'}},
  {name: 'opencode: profile, needs 2', op: 'opencode', entries: [opencode('echo 1.2.3')], request: {command: 'opencode', require_v2: true}},
  {name: 'opencode: profile, no helper', op: 'opencode', entries: [opencode('echo 2.3.0')], request: {command: 'opencode', profile: {id: 'work', context_revision: 'r1'}}},
  {name: 'opencode: profile locked', op: 'opencode', entries: [opencode('echo 2.3.0'), platform('echo \'{"profile_lock": true}\'')],
    request: {command: 'opencode', profile: {id: 'work', context_revision: 'r1'}, require_lock: true, require_v2: true}},
  {name: 'opencode: profile lock as 1', op: 'opencode', entries: [opencode('echo 2.3.0'), platform('echo \'{"profile_lock": 1}\'')],
    request: {command: 'opencode', profile: {id: 'work', context_revision: 'r1'}}},
  {name: 'opencode: profile capability refused', op: 'opencode', entries: [opencode('echo 2.3.0'), platform('echo \'{"profile_lock": true}\'; exit 1')],
    request: {command: 'opencode', profile: {id: 'work', context_revision: 'r1'}}},
  {name: 'opencode: profile capability other', op: 'opencode', entries: [opencode('echo 2.3.0'), platform('echo \'{"profile_lock": true, "x": 1}\'')],
    request: {command: 'opencode', profile: {id: 'work', context_revision: 'r1'}}},
  {name: 'opencode: profile, route directory shared', op: 'opencode', entries: [opencode('echo 2.3.0'), platform('echo \'{"profile_lock": true}\'')],
    modes: [['run/session-mesh', 0o755]], request: {command: 'opencode', profile: {id: 'work', context_revision: 'r1'}}},
  {name: 'opencode: profile, no route directory', op: 'opencode', entries: [opencode('echo 2.3.0'), platform('echo \'{"profile_lock": true}\'')],
    env: {MESH_RUNTIME_DIR: '{W}/elsewhere'}, request: {command: 'opencode', profile: {id: 'work', context_revision: 'r1'}}},
  {name: 'opencode: profile, other launcher', op: 'opencode', entries: [opencode('echo 2.3.0')],
    request: {command: '/bin/true', profile: {id: 'work', context_revision: 'r1'}}},
  {name: 'opencode: unbalanced quote', op: 'opencode', entries: [opencode('echo 1.2.3')], request: {command: "opencode 'x"}},

  // _gemini_command
  {name: 'gemini: no user settings', op: 'gemini', request: {command: 'gemini --yolo'}},
  {name: 'gemini: user settings and entries', op: 'gemini', request: {command: 'gemini'}, entries: [
    {path: 'home/.gemini/settings.json', file: JSON.stringify({
      ui: {theme: 'x'}, mcpServers: {mine: {command: 'a'}, 'mesh-board': {command: 'old'}},
      hooks: {BeforeTool: [{matcher: '*', hooks: [{type: 'command', command: '/old/bin/mesh-event gemini >/dev/null 2>&1 || true'}, {type: 'command', command: 'mine'}]},
        {hooks: [{type: 'command', command: "'/o p/mesh-event' gemini"}]}, 'odd'], Other: []},
      n: [1.0, 2.5e-7, 123456789012345678901234567890, 'ü'],
    })},
    {path: 'home/.gemini/GEMINI.md', file: 'm'}, {path: 'home/.gemini/extensions', dir: true},
    {path: 'home/.gemini/trustedFolders.json', file: '{}'}, {path: 'home/.gemini/tmp', dir: true},
    {path: 'home/.gemini/oauth_creds.json', file: 'secret-free fixture'},
    {path: 'conf/gemini-home/.gemini/trustedFolders.json', link: '{W}/home/.gemini/trustedFolders.json'},
    {path: 'conf/gemini-home/.gemini/GEMINI.md', link: '{W}/home/.gemini/GEMINI.md'},
    {path: 'conf/gemini-home/.gemini/gone', link: '{W}/home/.gemini/gone'},
    {path: 'conf/gemini-home/.gemini/extensions', link: '{W}/elsewhere'},
    {path: 'conf/gemini-home/.gemini/tmp/chat.json', file: 'kept'},
    {path: 'conf/gemini-home/.gemini/plain', file: 'kept'},
  ]},
  {name: 'gemini: GEMINI_CLI_HOME and trusted folders path', op: 'gemini', request: {command: 'gemini'},
    env: {GEMINI_CLI_HOME: '{W}/ghome', GEMINI_CLI_TRUSTED_FOLDERS_PATH: '{W}//trust/./t.json'},
    entries: [{path: 'ghome/.gemini/settings.json', file: '{"hooks": {}}'}]},
  {name: 'gemini: no board bridge', op: 'gemini', installed: ['mesh-event'], request: {command: 'gemini'},
    entries: [{path: 'home/.gemini/settings.json', file: '{"mcpServers": 3}'}]},
  {name: 'gemini: mcpServers not an object', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{"mcpServers": []}'}]},
  {name: 'gemini: hooks not an object', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{"hooks": null}'}]},
  {name: 'gemini: hook event not a list', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{"hooks": {"AfterAgent": {}}}'}]},
  {name: 'gemini: NaN', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{"a": NaN}'}]},
  {name: 'gemini: -Infinity', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{"a": [-Infinity]}'}]},
  {name: 'gemini: invalid JSON', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{"a": }'}]},
  {name: 'gemini: not UTF-8', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: Buffer.from([0x7b, 0xc3, 0x7d])}]},
  {name: 'gemini: not an object', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '[]'}]},
  {name: 'gemini: repeated key', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{"a": 1, "b": 2, "a": 3}'}]},
  {name: 'gemini: too large', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: `{"a": "${'x'.repeat(1024 * 1024)}"}`}]},
  {name: 'gemini: a directory', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', dir: true}]},
  {name: 'gemini: a dangling link', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', link: '{W}/none'}]},
  {name: 'gemini: unreadable', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'home/.gemini/settings.json', file: '{}', mode: 0o000}]},
  {name: 'gemini: overlay directory not writable', op: 'gemini', request: {command: 'gemini'}, entries: [{path: 'conf/gemini-home', dir: true, mode: 0o500}]},

  // _copilot_command
  {name: 'copilot: plain', op: 'copilot', request: {command: 'copilot'}},
  {name: 'copilot: options and trace journal', op: 'copilot', env: {MESH_MCP_TRACE_JOURNAL: '{W}/t.jsonl'}, request: {command: "copilot --resume=x --model 'gpt 5'"}},
  {name: 'copilot: board only', op: 'copilot', installed: ['mesh-board-mcp'], request: {command: 'copilot'}},
  {name: 'copilot: no bridge', op: 'copilot', installed: [], request: {command: 'copilot -p hi'}},
  {name: 'copilot: not copilot', op: 'copilot', request: {command: '/usr/bin/copilot'}},
  {name: 'copilot: empty', op: 'copilot', request: {command: '  '}},
  {name: 'copilot: unbalanced quote', op: 'copilot', request: {command: 'copilot "x'}},

  // _prepare_vibe
  {name: 'vibe: plain', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}},
  {name: 'vibe: absolute program, options', op: 'vibe', request: {command: "/opt/v/vibe --agent 'a b'", cwd: '{W}/work'}},
  {name: 'vibe: not vibe', op: 'vibe', request: {command: 'vibe2', cwd: '{W}/work'}},
  {name: 'vibe: user and project limits', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}, entries: [
    {path: 'home/.vibe/config.toml', file: '[[mcp_servers]]\nname = "mesh-board"\ndisabled_tools = ["whiteboard_get", "z", 3]\n[[mcp_servers]]\nname = "other"\ndisabled = true\n'},
    {path: 'work/.vibe/config.toml', file: '[[mcp_servers]]\nname = "mesh-work"\ndisabled = true\ndisabled_tools = ["work_log"]\n[[mcp_servers]]\nname = "mesh-board"\ndisabled_tools = ["a"]\n'},
  ]},
  {name: 'vibe: VIBE_HOME and invalid TOML', op: 'vibe', env: {VIBE_HOME: '~/vh'}, request: {command: 'vibe', cwd: '{W}/work'},
    entries: [{path: 'home/vh/config.toml', file: '[[mcp_servers]\nname = 1'}]},
  {name: 'vibe: project config is a directory', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}, entries: [{path: 'work/.vibe/config.toml', dir: true}]},
  {name: 'vibe: too large', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}, entries: [{path: 'home/.vibe/config.toml', file: `# ${'x'.repeat(1 << 20)}`}]},
  {name: 'vibe: not UTF-8', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}, entries: [{path: 'home/.vibe/config.toml', file: Buffer.from([0x23, 0xff])}]},
  {name: 'vibe: unreadable config ignored', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}, entries: [{path: 'home/.vibe/config.toml', file: '[[mcp_servers]]\nname = "mesh-board"\ndisabled = true\n', mode: 0o000}]},
  {name: 'vibe: too many tools', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'},
    entries: [{path: 'home/.vibe/config.toml', file: `[[mcp_servers]]\nname = "mesh-work"\ndisabled_tools = [${Array.from({length: 257}, (_, i) => `"t${i}"`).join(', ')}]\n`}]},
  {name: 'vibe: no event helper', op: 'vibe', installed: ['mesh-board-mcp', 'work-mcp'], request: {command: 'vibe', cwd: '{W}/work'}},
  {name: 'vibe: no bridge', op: 'vibe', installed: ['mesh-event'], request: {command: 'vibe --x', cwd: '{W}/work'}},
  {name: 'vibe: project context hook', op: 'vibe', installed: [...DEFAULT_INSTALLED, 'work-read'], request: {command: 'vibe', cwd: '{W}/work'}},
  {name: 'vibe: project context switched off', op: 'vibe', env: {MESH_PROJECT_HOOKS: ' Off '}, installed: [...DEFAULT_INSTALLED, 'work-read'], request: {command: 'vibe', cwd: '{W}/work'}},
  {name: 'vibe: hooks root is a file', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}, entries: [{path: 'conf/mesh-vibe-hooks', file: 'x'}]},
  {name: 'vibe: hooks root not writable', op: 'vibe', request: {command: 'vibe', cwd: '{W}/work'}, entries: [{path: 'conf/mesh-vibe-hooks', dir: true, mode: 0o500}]},
  {name: 'vibe: unbalanced quote', op: 'vibe', request: {command: "vibe 'x", cwd: '{W}/work'}},
];

test('the launch helpers match server.py on every world (answers and files)', {timeout: 600_000}, async () => {
  const port = await freePort();
  const results: Awaited<ReturnType<typeof compare>>[] = [];
  const queue = WORLDS.map((world, index) => ({world, index}));
  const workers = Array.from({length: Math.min(6, os.cpus().length)}, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) results.push(await compare(item.world, item.index, port));
  });
  await Promise.all(workers);
  const differ = results.filter(r => JSON.stringify(r.pyAnswer) !== JSON.stringify(r.mlAnswer)
    || JSON.stringify(r.pyTree) !== JSON.stringify(r.mlTree));
  if (differ.length) console.log(`differ: ${differ.map(r => r.world.name).join(' | ')}`);
  for (const r of differ) {
    assert.deepEqual(r.mlAnswer, r.pyAnswer, `${r.world.name}: answer`);
    assert.deepEqual(r.mlTree, r.pyTree, `${r.world.name}: files`);
  }
  assert.equal(results.length, WORLDS.length);
  // Every helper and every outcome class is exercised.
  const kinds = new Set(results.map(r => `${r.world.op}:${'ok' in r.pyAnswer ? 'ok' : 'crash' in r.pyAnswer ? 'crash' : r.pyAnswer.status}`));
  for (const expected of ['reach:ok', 'pi:ok', 'pi:503', 'pi:crash', 'opencode:ok', 'opencode:409', 'opencode:crash', 'gemini:ok', 'gemini:503',
    'copilot:ok', 'copilot:400', 'copilot:crash', 'vibe:ok', 'vibe:400', 'vibe:409', 'vibe:503', 'vibe:crash']) {
    assert.ok(kinds.has(expected), `no world gives ${expected}: ${[...kinds].sort().join(" ")}`);
  }
});
