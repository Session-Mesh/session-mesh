// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The OCaml PTY host client (ocaml/pty_client, probe MESH_PTY_CLIENT_PROBE) against the Python one, step by step:
// - the Python side is ptyhost.py itself, and server.py's own host(), type_into, _exact_host_ack and _finite_number,
//   taken from server.py's source with ast (aiohttp is replaced by two exception classes that check `text` as it does);
// - against the real native host (MESH_PTYHOST_CMD) in a temporary runtime directory: Python's step goes through a
//   recording proxy; the OCaml step must send the same request bytes, and is answered with the host's recorded reply
//   bytes, so that both read the same reply even for steps that change the host;
// - against a scripted host for what a real host does not do on demand (malformed or oversize frames, a close in
//   the middle of a reply, no reply at all);
// - each side prints the outcome as JSON: the exception class server.py raises, or the reply (json.dumps), or the
//   caller's reading of it; the two lines are compared byte for byte.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {nativePtyhost} from './helpers/native-ptyhost.ts';
import {nativeProbe, REPO} from './native-probe.ts';

const PROBE = nativeProbe('MESH_PTY_CLIENT_PROBE');

// The definitions the driver runs, cut from server.py once (argv: repo).
const EXTRACT = String.raw`
import ast, pathlib, sys
source = pathlib.Path(sys.argv[1], "server.py").read_text()
wanted = {"HostNotReached", "HostBadReply", "host", "type_into", "_exact_host_ack", "_finite_number"}
nodes = [n for n in ast.parse(source).body if getattr(n, "name", None) in wanted]
assert {n.name for n in nodes} == wanted, "server.py no longer defines " + str(wanted - {n.name for n in nodes})
print("\n\n".join(ast.get_source_segment(source, n) for n in nodes))
`;

// argv: repo, socket, step (JSON), EXTRACT's output. One outcome line on stdout.
const PYTHON = String.raw`
import asyncio, json, math, pathlib, sys
sys.path.insert(0, sys.argv[1])
import ptyhost
ptyhost.SOCK = pathlib.Path(sys.argv[2])
step = json.loads(sys.argv[3])

class _HTTP(Exception):
    def __init__(self, *, text=None):
        if text is not None and not isinstance(text, str):   # aiohttp's check
            raise TypeError("text argument must be str")
        super().__init__(text)
        self.text = text
class web:
    HTTPServiceUnavailable = type("HTTPServiceUnavailable", (_HTTP,), {})
    HTTPBadRequest = type("HTTPBadRequest", (_HTTP,), {})

ns = {"asyncio": asyncio, "ptyhost": ptyhost, "web": web, "math": math}
exec(compile(sys.argv[4], "server.py", "exec"), ns)   # EXTRACT's output: server.py's own definitions

def out(**fields):
    print(json.dumps(fields))

def failed(exc):
    fields = {"class": type(exc).__name__}
    if fields["class"] == "HTTPBadRequest":
        fields["text"] = exc.text
    return fields

def rows(reply, receipt):
    if not isinstance(reply, list):
        return None
    shown = []
    for row in reply:
        if (isinstance(row, dict) and isinstance(row.get("name"), str) and ns["_finite_number"](row.get("created"))
                and (not receipt or isinstance(row.get("creation_receipt"), str))):
            shown.append(row["name"] + ("|" + row["creation_receipt"] if receipt else "") + "|" + json.dumps(row["created"]))
        else:
            shown.append("unreadable")
    return json.dumps(shown)

def ack(reply):
    return "acked" if ns["_exact_host_ack"](reply, True) else "not_acked" if ns["_exact_host_ack"](reply, False) else "other"

def stop(stopped):   # _stop_agent
    if isinstance(stopped, dict) and stopped.get("ok") is True and ns["_finite_number"](stopped.get("created")):
        return "stopped:" + json.dumps(stopped["created"])
    import re
    reason = stopped.get("reason") if isinstance(stopped, dict) else None
    reason = reason if isinstance(reason, str) and re.fullmatch(r"[a-z_]{1,40}", reason) else "refused"
    return "not_stopped:" + reason

def cancel(reply):
    if type(reply) is dict and set(reply) == {"ok", "cancelled"} and reply["ok"] is True and type(reply["cancelled"]) is bool:
        return "cancelled:" + ("true" if reply["cancelled"] else "false")
    if reply == {"ok": False, "reason": "stale_incarnation"}:
        return "stale"
    return "other"

def notify(result):   # agentwake
    reason = result.get("reason")
    return json.dumps([bool(result.get("ok")), result.get("accepted") is True, reason if isinstance(reason, str) else None])

def answer(op, reply):
    if op in ("list", "list_bound"):
        return rows(reply, op == "list_bound")
    if op == "new":
        return "sent"
    if op in ("kill_if", "start_if", "switch_input_acquire", "switch_input_release"):
        return ack(reply)
    if op == "stop_agent_if":
        return stop(reply)
    if op == "cancel_submit":
        return cancel(reply)
    if op == "notify_if":
        return notify(reply) if isinstance(reply, dict) else None
    if op == "processes":
        return json.dumps(reply)
    raise SystemExit("unknown op " + op)

async def main():
    if "raw" in step:
        if "pad" in step:   # a long request, too long for the command line
            step["raw"]["pad"] = "x" * step["pad"]
        try:
            reply = await ns["host"](step["raw"], step.get("timeout"))
        except Exception as exc:
            return out(**failed(exc))
        return out(**{"class": "ok", "reply": json.dumps(reply)})
    if "typed" in step:
        op = step["typed"]
        request = {"op": op, **step.get("args", {})}
        if op == "update_notice":   # _update_notice: ptyhost.request, any failure is the caller's
            try:
                reply = await ptyhost.request(request)
            except Exception as exc:
                return out(**failed(exc))
            update = reply.get("update") if isinstance(reply, dict) and reply.get("ok") is True else None
            return out(**{"class": "ok", "answer": json.dumps(update) if isinstance(update, dict) else "none"})
        if op == "update_notes":   # _update_notes
            try:
                reply = await ptyhost.request(request)
            except Exception as exc:
                return out(**failed(exc))
            notes = reply.get("notes") if isinstance(reply, dict) else None
            good = isinstance(notes, dict) and isinstance(notes.get("body"), str)
            return out(**{"class": "ok", "answer": json.dumps(notes) if good else "none"})
        try:
            reply = await ns["host"](request, 15 if op == "stop_agent_if" else None)
        except Exception as exc:
            return out(**failed(exc))
        shown = answer(op, reply)
        return out(**({"class": "CallerError"} if shown is None else {"class": "ok", "answer": shown}))
    try:   # api_push_act around type_into
        await ns["type_into"](step["type_into"], step["data"].encode())
    except (OSError, LookupError, asyncio.IncompleteReadError, asyncio.TimeoutError, ValueError) as e:
        return out(**{"class": "unreachable", "status": 503, "text": f"Session unreachable: {e}"})
    except Exception:
        return out(**{"class": "unreachable", "status": 500, "text": "500 Internal Server Error\n\nServer got itself in trouble"})
    out(**{"class": "ok"})

asyncio.run(main())
`;

type Run = {stdout: string; stderr: string; code: number | null};

function run(command: string, args: string[], cwd: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: driverEnv});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({stdout, stderr, code}));
  });
}

let work = '';
let scratch = '';
let hostSocket = '';
let host: ReturnType<typeof spawn> | null = null;
let definitions = '';
// Both clients run with the temporary directories only: nothing resolves to the live socket or configuration.
let driverEnv: NodeJS.ProcessEnv = {PATH: process.env.PATH, LANG: 'C.UTF-8'};

async function python(socket: string, step: object): Promise<string> {
  const result = await run('python3', ['-I', '-c', PYTHON, REPO, socket, JSON.stringify(step), definitions], scratch);
  assert.equal(result.code, 0, `python: ${result.stderr}`);
  return result.stdout.trim();
}

async function ocaml(socket: string, step: object): Promise<string> {
  const result = await run(PROBE, [socket, JSON.stringify(step)], scratch);
  assert.equal(result.code, 0, `probe: ${result.stderr}`);
  return result.stdout.trim();
}

// ---- the scripted host: one behaviour for every connection until changed

type Behaviour =
  | {kind: 'proxy'; target: string}   // relay to the real host, recording its reply
  | {kind: 'reply'; bytes: Buffer; then: 'close' | 'hang'}   // after one whole request frame
  | {kind: 'hang'};

class Scripted {
  behaviour: Behaviour = {kind: 'hang'};
  requests: Buffer[] = [];   // the bytes of each connection, client to host
  replies: Buffer[] = [];    // in proxy mode, the host's bytes of each connection
  private server: net.Server;
  private sockets = new Set<net.Socket>();

  readonly path: string;

  constructor(socketPath: string) {
    this.path = socketPath;
    this.server = net.createServer(socket => this.accept(socket));
  }

  listen(): Promise<void> {
    return new Promise(resolve => this.server.listen(this.path, () => resolve()));
  }

  close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    return new Promise(resolve => this.server.close(() => resolve()));
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const index = this.requests.length;
    this.requests.push(Buffer.alloc(0));
    const behaviour = this.behaviour;
    if (behaviour.kind === 'proxy') {
      this.replies[index] = Buffer.alloc(0);
      const upstream = net.createConnection(behaviour.target);
      upstream.on('error', () => socket.destroy());
      upstream.on('data', chunk => { this.replies[index] = Buffer.concat([this.replies[index]!, chunk]); socket.write(chunk); });
      upstream.on('end', () => socket.end());
      socket.on('data', chunk => { this.requests[index] = Buffer.concat([this.requests[index]!, chunk]); upstream.write(chunk); });
      socket.on('end', () => upstream.end());
      return;
    }
    let answered = false;
    socket.on('data', chunk => {
      const seen = this.requests[index] = Buffer.concat([this.requests[index]!, chunk]);
      if (answered || behaviour.kind !== 'reply' || seen.length < 5 || seen.length < 5 + seen.readUInt32BE(1)) return;
      answered = true;
      socket.write(behaviour.bytes);
      if (behaviour.then === 'close') socket.end();
    });
  }
}

let scripted: Scripted;

function frame(kind: string, payload: Buffer | string): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/** Python through the proxy to the real host, then OCaml answered with the same reply bytes. */
async function againstHost(step: object): Promise<string> {
  scripted.behaviour = {kind: 'proxy', target: hostSocket};
  const first = scripted.requests.length;
  const fromPython = await python(scripted.path, step);
  assert.equal(scripted.requests.length, first + 1, 'one connection per request');
  const recorded = scripted.replies[first]!;
  scripted.behaviour = {kind: 'reply', bytes: recorded, then: 'close'};
  const fromOcaml = await ocaml(scripted.path, step);
  assert.equal(scripted.requests[first + 1]!.toString('latin1'), scripted.requests[first]!.toString('latin1'),
    `the same request bytes for ${JSON.stringify(step)}`);
  assert.equal(fromOcaml, fromPython, `the same outcome for ${JSON.stringify(step)}`);
  return fromPython;
}

/** Both clients against the scripted behaviour. */
async function againstScript(behaviour: Behaviour, step: object): Promise<string> {
  scripted.behaviour = behaviour;
  const fromPython = await python(scripted.path, step);
  const fromOcaml = await ocaml(scripted.path, step);
  assert.equal(fromOcaml, fromPython, `the same outcome for ${JSON.stringify(step)} (${behaviour.kind})`);
  return fromPython;
}

async function direct(socket: string, step: object): Promise<string> {
  const fromPython = await python(socket, step);
  const fromOcaml = await ocaml(socket, step);
  assert.equal(fromOcaml, fromPython, `the same outcome for ${JSON.stringify(step)}`);
  return fromPython;
}

let compared = 0;
const counted = async (promise: Promise<string>): Promise<string> => { const line = await promise; compared += 1; return line; };

before(async () => {
  // A short path: a Unix socket path is at most 104 bytes on macOS.
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'mpc-'));
  scratch = path.join(work, 's');
  fs.mkdirSync(scratch);
  const runtime = path.join(work, 'r');
  const home = path.join(work, 'h');
  const conf = path.join(work, 'c');
  for (const dir of [runtime, home, conf]) fs.mkdirSync(dir, {mode: 0o700});
  driverEnv = {PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, XDG_RUNTIME_DIR: runtime, MESH_RUNTIME_DIR: runtime,
    MESH_CONF_DIR: conf};
  const extracted = await run('python3', ['-I', '-c', EXTRACT, REPO], scratch);
  assert.equal(extracted.code, 0, extracted.stderr);
  definitions = extracted.stdout;
  const [command, ...args] = nativePtyhost();
  host = spawn(command!, args, {cwd: scratch, stdio: 'ignore',
    env: {PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtime, MESH_CONF_DIR: conf, LANG: 'C', SHELL: '/bin/bash'}});
  hostSocket = path.join(runtime, 'session-mesh', 'ptyhost.sock');
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(hostSocket)) {
    assert.ok(Date.now() < deadline, 'the PTY host did not start');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  scripted = new Scripted(path.join(work, 'f.sock'));
  await scripted.listen();
});

after(async () => {
  await scripted?.close();
  if (host) {
    const gone = new Promise(resolve => host!.once('close', resolve));
    host.kill('SIGTERM');
    await gone;
  }
  if (work) fs.rmSync(work, {recursive: true, force: true});
});

test('the operations against the real host: same request bytes, same outcome', async () => {
  assert.equal(await counted(againstHost({typed: 'list'})), '{"class": "ok", "answer": "[]"}');
  await counted(againstHost({raw: {op: 'list'}}));
  const meta = {agent: null, known_agent: null, nonce: 'n1'};
  const created = JSON.parse(await counted(againstHost({typed: 'new', args: {name: 'dt-é', cwd: scratch, command: null,
    env: {MESH_SESSION: 'dt-é'}, meta}})));
  assert.equal(created.class, 'ok', JSON.stringify(created));
  const listed = JSON.parse(JSON.parse(await counted(againstHost({typed: 'list'}))).answer) as string[];
  assert.equal(listed.length, 1);
  const stamp = JSON.parse(listed[0]!.split('|')[1]!) as number;
  await counted(againstHost({raw: {op: 'list'}}));
  const bound = JSON.parse(JSON.parse(await counted(againstHost({typed: 'list_bound'}))).answer) as string[];
  const receipt = bound[0]!.split('|')[1]!;
  const session = {name: 'dt-é', created: stamp};
  // a refused duplicate: the host's own error, a 400
  const duplicate = await counted(againstHost({typed: 'new', args: {name: 'dt-é', cwd: scratch, command: null, env: {}, meta}}));
  assert.match(duplicate, /HTTPBadRequest.*Name already taken/);
  assert.match(await counted(againstHost({raw: {op: 'no_such_op'}})), /HTTPBadRequest.*invalid request/);
  assert.match(await counted(againstHost({typed: 'kill_if', args: {name: 'dt-é', created: stamp + 1}})), /not_acked/);
  assert.match(await counted(againstHost({typed: 'kill_if', args: {name: 'nobody', created: 1.5}})), /not_acked/);
  await counted(againstHost({typed: 'cancel_submit', args: session}));
  await counted(againstHost({typed: 'cancel_submit', args: {name: 'nobody', created: 2}}));
  await counted(againstHost({typed: 'notify_if', args: {...session, agent: 'codex', notification_id: 'a'.repeat(32), count: 1,
    through_seq: 1, idle_since: stamp}}));
  await counted(againstHost({typed: 'notify_if', args: {name: 'nobody', created: 1, agent: 'codex', notification_id: 'b'.repeat(32),
    count: 1, through_seq: 1, idle_since: 1}}));
  await counted(againstHost({typed: 'switch_input_acquire', args: {...session, creation_receipt: 'not-a-receipt', fence_id: 'c'.repeat(64)}}));
  await counted(againstHost({typed: 'switch_input_release', args: {...session, creation_receipt: receipt, fence_id: 'd'.repeat(64)}}));
  // an idle shell: the host may answer with a new incarnation
  const stop = JSON.parse(await counted(againstHost({typed: 'stop_agent_if', args: {...session, agent: 'claude'}}))).answer as string;
  if (stop.startsWith('stopped:')) session.created = JSON.parse(stop.slice('stopped:'.length)) as number;
  await counted(againstHost({typed: 'stop_agent_if', args: {name: 'nobody', created: 3, agent: 'claude', fence_id: 'e'.repeat(64),
    agent_pid: 1, agent_incarnation: '7', agent_input_at: 2.5}}));
  await counted(againstHost({typed: 'start_if', args: {name: 'nobody', created: 4, command: 'true'}}));
  await counted(againstHost({typed: 'start_if', args: {name: 'nobody', created: 4, command: 'true', meta: {nonce: 'x'}, fence_id: 'f'.repeat(64)}}));
  await counted(againstHost({typed: 'processes', args: {pids: []}}));
  // the stateless steps again, each client on the live socket without the proxy
  for (const step of [{raw: {op: 'no_such_op'}}, {typed: 'kill_if', args: {name: 'nobody', created: 1.5}},
    {typed: 'cancel_submit', args: {name: 'nobody', created: 2}},
    {typed: 'notify_if', args: {name: 'nobody', created: 1, agent: 'codex', notification_id: 'b'.repeat(32), count: 1,
      through_seq: 1, idle_since: 1}},
    {typed: 'start_if', args: {name: 'nobody', created: 4, command: 'true'}}, {typed: 'processes', args: {pids: []}},
    {typed: 'update_notes'}, {typed: 'list_bound'}]) {
    await counted(direct(hostSocket, step));
  }
  await counted(againstHost({typed: 'update_notice'}));
  await counted(againstHost({typed: 'update_notes'}));
  // write input: the refusal of an unknown session, then a line typed by the OCaml client that the shell runs
  assert.equal(await counted(direct(hostSocket, {type_into: 'nobody', data: 'x'})),
    '{"class": "unreachable", "status": 503, "text": "Session unreachable: invalid request"}');
  assert.equal(await ocaml(hostSocket, {type_into: 'dt-é', data: 'echo pty-client-$((6*7))\r'}), '{"class": "ok"}');
  const deadline = Date.now() + 10000;
  for (;;) {
    const seen = await run('python3', ['-I', '-c', String.raw`
import asyncio, pathlib, sys
sys.path.insert(0, sys.argv[1])
import ptyhost
ptyhost.SOCK = pathlib.Path(sys.argv[2])
async def main():
    reader, writer, _ = await ptyhost.attach_info(sys.argv[3], 24, 80)
    data = b""
    try:
        while True:
            kind, payload = await asyncio.wait_for(ptyhost.read_frame(reader), 0.5)
            if kind == b"D":
                data += payload
    except (asyncio.TimeoutError, asyncio.IncompleteReadError):
        pass
    writer.close()
    print("seen" if b"pty-client-42" in data else "absent")
asyncio.run(main())
`, REPO, hostSocket, 'dt-é'], scratch);
    if (seen.stdout.trim() === 'seen') break;
    assert.ok(Date.now() < deadline, `the typed line did not run: ${seen.stdout}${seen.stderr}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.match(await counted(againstHost({typed: 'kill_if', args: session})), /"acked"/);
  // the live socket, without the proxy: the listing reads the same way
  await counted(direct(hostSocket, {typed: 'update_notice'}));
  // a request over the frame bound: the host closes on its header
  assert.match(await counted(direct(hostSocket, {raw: {op: 'list'}, pad: 300 * 1024})), /HTTPServiceUnavailable/);
});

test('transport failures and malformed replies: the same exception class', async () => {
  const missing = path.join(work, 'none.sock');
  assert.match(await counted(direct(missing, {raw: {op: 'list'}})), /HostNotReached/);
  assert.match(await counted(direct(missing, {typed: 'kill_if', args: {name: 'a', created: 1}})), /HostNotReached/);
  const list = {raw: {op: 'list'}, timeout: 0.5};
  const cases: [Behaviour, RegExp][] = [
    [{kind: 'reply', bytes: frame('D', '[]'), then: 'close'}, /HostBadReply/],
    [{kind: 'reply', bytes: frame('C', '{'), then: 'close'}, /HostBadReply/],
    [{kind: 'reply', bytes: frame('C', ''), then: 'close'}, /HostBadReply/],
    [{kind: 'reply', bytes: frame('C', Buffer.from([0x5b, 0x22, 0xff, 0x22, 0x5d])), then: 'close'}, /HostBadReply/],
    [{kind: 'reply', bytes: frame('C', '[1] [2]'), then: 'close'}, /HostBadReply/],
    // a header over the bound (C: 256 KiB; D: 8 MiB): refused before reading
    [{kind: 'reply', bytes: Buffer.from([0x43, 0x00, 0x04, 0x00, 0x01]), then: 'hang'}, /HTTPServiceUnavailable/],
    [{kind: 'reply', bytes: Buffer.from([0x44, 0x00, 0x80, 0x00, 0x01]), then: 'hang'}, /HTTPServiceUnavailable/],
    // closed before a reply, inside the header, inside the payload
    [{kind: 'reply', bytes: Buffer.alloc(0), then: 'close'}, /HTTPServiceUnavailable/],
    [{kind: 'reply', bytes: frame('C', '[]').subarray(0, 3), then: 'close'}, /HTTPServiceUnavailable/],
    [{kind: 'reply', bytes: frame('C', '[1, 2, 3]').subarray(0, 8), then: 'close'}, /HTTPServiceUnavailable/],
    // no reply at all, or half a reply and silence: the timeout
    [{kind: 'hang'}, /HTTPServiceUnavailable/],
    [{kind: 'reply', bytes: frame('C', '[1, 2, 3]').subarray(0, 8), then: 'hang'}, /HTTPServiceUnavailable/],
    // server.host's judgement
    [{kind: 'reply', bytes: frame('C', '{"error": "no such session"}'), then: 'close'}, /HTTPBadRequest.*no such session/],
    [{kind: 'reply', bytes: frame('C', '{"error": "a", "error": "b"}'), then: 'close'}, /HTTPBadRequest.*"b"/],
    [{kind: 'reply', bytes: frame('C', '{"error": 7}'), then: 'close'}, /TypeError/],
    [{kind: 'reply', bytes: frame('C', '{"error": {"x": 1}}'), then: 'close'}, /TypeError/],
    [{kind: 'reply', bytes: frame('C', '{"error": ""}'), then: 'close'}, /"ok"/],
    [{kind: 'reply', bytes: frame('C', '{"error": 0, "ok": true}'), then: 'close'}, /"ok"/],
    // replies read as json.loads reads them, written back as json.dumps writes them
    [{kind: 'reply', bytes: frame('C', '﻿[]'), then: 'close'}, /"ok"/],
    [{kind: 'reply', bytes: frame('C', ' {"a": 1, "a": 2, "b": [NaN, Infinity, -Infinity]} '), then: 'close'}, /"ok"/],
    [{kind: 'reply', bytes: frame('C', '[1e16, 0.1, 1.0, -0.0, 1e-7, 123456789012345678901234567890, 1E400]'), then: 'close'}, /"ok"/],
    [{kind: 'reply', bytes: frame('C', '["é", "\\ud83d\\ude00", "\\u0001", "\\/"]'), then: 'close'}, /"ok"/],
    [{kind: 'reply', bytes: frame('C', '[' + '['.repeat(100) + ']'.repeat(100) + ']'), then: 'close'}, /"ok"/],
  ];
  for (const [behaviour, expected] of cases) {
    assert.match(await counted(againstScript(behaviour, list)), expected, JSON.stringify(behaviour));
  }
  // Recorded divergence: an encoded surrogate (ED A0 80) inside a string. json.loads decodes bytes with
  // surrogatepass and keeps it; the OCaml client requires UTF-8 and calls the reply bad. A native host never
  // writes one (its JSON writer and its request parser are UTF-8 only).
  scripted.behaviour = {kind: 'reply', bytes: frame('C', Buffer.from([0x5b, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x5d])), then: 'close'};
  assert.equal(await python(scripted.path, list), '{"class": "ok", "reply": "[\\"\\\\ud800\\"]"}');
  assert.equal(await ocaml(scripted.path, list), '{"class": "HostBadReply"}');
});

test('typed answers of unusual replies: read as the Python callers read them', async () => {
  const reply = (text: string): Behaviour => ({kind: 'reply', bytes: frame('C', text), then: 'close'});
  const session = {name: 'a', created: 1764500000.123456};
  const cases: [object, string, RegExp][] = [
    [{typed: 'list'}, '{"a": 1}', /CallerError/],
    [{typed: 'list'}, '[{"name": "a", "created": 1}, {"name": "b"}, 3, {"name": "c", "created": true}, {"name": 1, "created": 2}, {"name": "d", "created": NaN}]', /unreadable/],
    [{typed: 'list_bound'}, '[{"name": "a", "creation_receipt": "r", "created": 2.5}, {"name": "a", "created": 2.5}]', /unreadable/],
    [{typed: 'kill_if', args: session}, '{"ok": 1}', /other/],
    [{typed: 'kill_if', args: session}, '{"ok": true, "extra": 1}', /other/],
    [{typed: 'kill_if', args: session}, '{"ok": false}', /not_acked/],
    [{typed: 'kill_if', args: session}, '[true]', /other/],
    [{typed: 'start_if', args: {...session, command: 'c'}}, '{"ok": true}', /"acked"/],
    [{typed: 'stop_agent_if', args: {...session, agent: 'claude'}}, '{"ok": true, "created": 5}', /stopped:5/],
    [{typed: 'stop_agent_if', args: {...session, agent: 'claude'}}, '{"ok": true, "created": true}', /not_stopped:refused/],
    [{typed: 'stop_agent_if', args: {...session, agent: 'claude'}}, '{"ok": false, "reason": "Bad Reason"}', /not_stopped:refused/],
    [{typed: 'stop_agent_if', args: {...session, agent: 'claude'}}, '{"ok": false, "reason": "' + 'a'.repeat(41) + '"}', /not_stopped:refused/],
    [{typed: 'stop_agent_if', args: {...session, agent: 'claude'}}, '"x"', /not_stopped:refused/],
    [{typed: 'cancel_submit', args: session}, '{"cancelled": false, "ok": true}', /cancelled:false/],
    [{typed: 'cancel_submit', args: session}, '{"reason": "stale_incarnation", "ok": false}', /stale/],
    [{typed: 'notify_if', args: {...session, agent: 'codex', notification_id: 'n', count: 1, through_seq: 1, idle_since: 1}},
      '{"ok": 1, "accepted": 1, "reason": 3}', /\[true, false, null\]/],
    [{typed: 'notify_if', args: {...session, agent: 'codex', notification_id: 'n', count: 1, through_seq: 1, idle_since: 1}},
      '[]', /CallerError/],
    [{typed: 'update_notice'}, '{"error": "invalid request"}', /none/],
    [{typed: 'update_notice'}, '{"ok": 1, "update": {"tag": "v"}}', /none/],
    [{typed: 'update_notice'}, '{"ok": true, "update": {"tag": "v"}}', /tag/],
    [{typed: 'update_notes'}, '{"notes": {"body": 1}}', /none/],
    [{typed: 'update_notes'}, '[]', /none/],
    [{typed: 'update_notes'}, '{"ok": true, "notes": {"body": "b", "tag": "v"}}', /body/],
    [{typed: 'processes', args: {pids: [1, 2]}}, '{"version": 1, "processes": [], "complete": true}', /version/],
  ];
  for (const [step, text, expected] of cases) {
    assert.match(await counted(againstScript(reply(text), step)), expected, `${JSON.stringify(step)} <- ${text}`);
  }
  // the request bytes of the typed constructors, against json.dumps of the same literal
  scripted.behaviour = reply('{"ok": true}');
  const first = scripted.requests.length;
  for (const step of cases.map(([s]) => s)) {
    await python(scripted.path, step);
    await ocaml(scripted.path, step);
  }
  for (let i = first; i < scripted.requests.length; i += 2) {
    assert.equal(scripted.requests[i + 1]!.toString('latin1'), scripted.requests[i]!.toString('latin1'));
  }
  // type_into's refusals
  const into = {type_into: 's', data: '1'};
  assert.match(await counted(againstScript(reply('{"ok": false}'), into)), /Session unreachable: None/);
  assert.match(await counted(againstScript(reply('{"ok": 0, "error": "gone"}'), into)), /Session unreachable: gone/);
  assert.match(await counted(againstScript(reply('[]'), into)), /500/);
});

test('every comparison ran', () => {
  assert.ok(compared >= 70, `compared ${compared}`);
  console.log(`pty-client differential: ${compared} comparisons`);
});
