// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Group G1 answered by mesh-web itself (ocaml/web/g1_routes.ml) against server.py: the vectors of
// web-front-g1-vectors.json, sent to server.py on its port and to mesh-web, must get the same status,
// fields and body, byte for byte. mesh-web runs here WITHOUT server.py behind it: a request it
// forwarded would be answered 502, so an equal answer proves the front answered it, refusals included.
// Each side has the same work programs (a shell script that reports its input and environment) and
// its own scripted PTY host for the project operations.
import assert from 'node:assert/strict';
import {type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, runServer, scratchHome, stopServer, type Scratch} from './mesh-server-lib.ts';
import {exchange, parseResponse, startFront, type Front, type Parsed, MESH_FORWARD_WEB} from './web-front-lib.ts';

type Body = {text?: string; size?: number; repeat?: string; latin1?: boolean};
type Vector = {name: string; method: string; path: string; auth: string; contentType?: string; origin?: string;
  accept?: string; body?: Body};

const VECTORS: Vector[] = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'web-front-g1-vectors.json'), 'utf8')).vectors;
const VOLATILE = new Set(['date', 'connection', 'keep-alive', 'server']);
const HOST = 'mesh.test';

function bodyOf(spec: Body | undefined): Buffer {
  if (!spec) return Buffer.alloc(0);
  if (spec.repeat !== undefined) return Buffer.alloc(spec.size!, spec.repeat);
  const text = Buffer.from(spec.text ?? '', spec.latin1 ? 'latin1' : 'utf8');
  if (spec.size === undefined) return text;
  // white space before the last character keeps a JSON text valid
  const pad = Buffer.alloc(spec.size - text.length, ' ');
  return Buffer.concat([text.subarray(0, text.length - 1), pad, text.subarray(text.length - 1)]);
}

function sessionToken(master: string): string {
  const nonce = NONCE;
  const key = crypto.createHmac('sha256', master).update('session-mesh/session-token/v1').digest();
  const mac = crypto.createHmac('sha256', key).update(`ms1\0agent1\0${nonce}`).digest('hex');
  return `ms1.agent1.${nonce}.${mac}`;
}

function credentials(auth: string, token: string): string {
  const cookie = crypto.createHmac('sha256', token).update('session-mesh').digest('hex');
  switch (auth) {
    case 'bearer': return `Authorization: Bearer ${token}\r\n`;
    case 'cookie': return `Cookie: mesh_auth=${cookie}\r\n`;
    case 'cookie-and-empty-authorization': return `Cookie: mesh_auth=${cookie}\r\nAuthorization:\r\n`;
    case 'none': return '';
    case 'wrong-bearer': return 'Authorization: Bearer nope\r\n';
    case 'forged-cookie': return `Cookie: mesh_auth=${'0'.repeat(64)}\r\n`;
    case 'session-token': return `Authorization: MeshSession ${sessionToken(token)}\r\n`;
    default: throw new Error(`unknown auth ${auth}`);
  }
}

function requestOf(v: Vector, token: string): Buffer {
  const body = bodyOf(v.body);
  const head = `${v.method} ${v.path} HTTP/1.1\r\nHost: ${HOST}\r\n${credentials(v.auth, token)}` +
    (v.origin ? `Origin: ${v.origin}\r\n` : '') + (v.accept ? `Accept: ${v.accept}\r\n` : '') +
    (v.contentType ? `Content-Type: ${v.contentType}\r\n` : '') +
    (v.body ? `Content-Length: ${body.length}\r\n` : '') + 'Connection: close\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

/** work-read and work-write: the byte count of the input, the child's environment, an exit code chosen by the input. */
function workPrograms(dir: string): {read: string; write: string} {
  const script = (name: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh
body=$(cat; printf x)
body=\${body%x}
n=$(printf %s "$body" | wc -c | tr -d ' ')
names=$(env | cut -d= -f1 | LC_ALL=C sort | tr '\\n' ,)
case "$body" in
  *exit3*) printf '{"error":"missing"}\\n'; exit 3;;
  *exit2*) printf '{"error":"bad"}\\n'; exit 2;;
  *exit8*) printf '{"error":"conflict"}\\n'; exit 8;;
  *exit5*) printf '{"error":"other"}\\n'; exit 5;;
  *noline*) printf '{"partial":true}'; exit 0;;
esac
printf '{"program":"${name}","bytes":%s,"home":"%s","wl_home":"%s","path":"%s","names":"%s"}\\n' "$n" "$HOME" "$WL_HOME" "$PATH" "$names"
`, {mode: 0o700});
    return file;
  };
  return {read: script('work-read'), write: script('work-write')};
}

const frame = (kind: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

const NONCE = 'ab'.repeat(16);
// agent1 is alive: its session token is a valid credential, of the wrong class for these routes
const LISTING = [{name: 'agent1', created: 1_700_000_000.5, meta: {nonce: NONCE}}];

type Host = {server: net.Server; ops: string[]};

/** A PTY host scripted by operation: one request per connection, as ptyhost.request makes them. */
async function projectHost(socketPath: string): Promise<Host> {
  const ops: string[] = [];
  const answer = (socket: net.Socket, raw: Buffer): void => {
    let request: Record<string, unknown> = {};
    try { request = JSON.parse(raw.toString('utf8')); } catch { /* answered as an unknown op */ }
    ops.push(String(request.op));
    const json = (value: unknown): void => { socket.end(frame('C', Buffer.from(JSON.stringify(value)))); };
    const read = (projectId: unknown): void => {
      if (projectId === 'p-err') json({error: 'unknown project'});
      else if (projectId === 'p-type') json({error: 7});
      else if (projectId === 'p-close') socket.destroy();
      else if (projectId === 'p-slow') setTimeout(() => json({error: 'late'}), 3000);
      else json({ok: true, raw: raw.toString('utf8')});
    };
    switch (request.op) {
      case 'list': return json(LISTING);
      case 'project_list': return json({error: 'no such project'});
      case 'project_status': return json({error: 5});
      case 'project_observation_status': return json({error: '', ok: true});
      case 'project_observation_page': return json([1, 'two', {three: 3.5}]);
      case 'project_observation_cancel': socket.destroy(); return;
      case 'project_observation_start': socket.end(frame('D', Buffer.from('{}'))); return;
      case 'project_settings': socket.end(frame('C', Buffer.from('{"ok":'))); return;
      case 'project_read': return read(request.project_id);
      // the bytes the client wrote: json.dumps of the request on both sides
      default: return json({ok: true, raw: raw.toString('utf8')});
    }
  };
  const server = net.createServer(socket => {
    socket.on('error', () => undefined);
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      if (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1))
        answer(socket, pending.subarray(5, 5 + pending.readUInt32BE(1)));
    });
  });
  fs.mkdirSync(path.dirname(socketPath), {recursive: true, mode: 0o700});
  await new Promise<void>(resolve => server.listen(socketPath, () => resolve()));
  return {server, ops};
}

/** Each request in turn on one connection, the next written once the previous response is complete. */
function conversation(port: number, requests: Buffer[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let at = 0;   // where the response to the request in flight starts
    let next = 0;
    const socket = net.connect({host: '127.0.0.1', port}, () => { socket.write(requests[next++]!); });
    const timer = setTimeout(() => { socket.destroy(); resolve(data); }, 10_000);
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      let parsed: Parsed | undefined;
      try { parsed = parseResponse(data.subarray(at)); } catch { return; }
      at = data.length - parsed.rest.length;
      if (next < requests.length) socket.write(requests[next++]!);
    });
    socket.on('end', () => { clearTimeout(timer); resolve(data); });
    socket.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') { clearTimeout(timer); resolve(data); } else reject(error);
    });
  });
}

/** Every response in `data`, one after the other. */
function responses(data: Buffer): Parsed[] {
  const out: Parsed[] = [];
  let rest = data;
  while (rest.length > 0) {
    const parsed = parseResponse(rest);
    out.push(parsed);
    rest = parsed.rest;
  }
  return out;
}

const keepAlive = (request: Buffer): Buffer => Buffer.from(request.toString('latin1').replace('Connection: close\r\n', ''), 'latin1');

function normalise(response: Parsed, where: Scratch): {status: number; headers: [string, string][]; body: string} {
  const body = response.body.toString('utf8').replaceAll(where.scratch, '<scratch>');
  const headers = response.headers.filter(([name]) => !VOLATILE.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {status: response.status, headers, body};
}

test('mesh-web answers the G1 routes as server.py does', {timeout: 300_000}, async () => {
  const env = (where: Scratch, programs: {read: string; write: string}): void => {
    Object.assign(where.env, {MESH_WORK_READ_CMD: programs.read, MESH_WORK_WRITE_CMD: programs.write,
      WL_HOME: path.join(where.scratch, 'wl')});
  };
  const direct = await scratchHome('front-g1-direct-');
  const front = await scratchHome('front-g1-native-');
  let python: ChildProcess | undefined;
  let mesh: Front | undefined;
  const hosts: Host[] = [];
  try {
    for (const where of [direct, front]) {
      env(where, workPrograms(where.scratch));
      hosts.push(await projectHost(path.join(where.env.XDG_RUNTIME_DIR!, 'session-mesh', 'ptyhost.sock')));
    }
    const started = await runServer(direct);
    python = started.child;
    assert.equal(started.result.listened, true, started.result.output);
    const token = fs.readFileSync(path.join(direct.confDir, 'token'), 'utf8').trim();
    // what server.py would have created: the token and the cookie generation 0
    fs.mkdirSync(front.confDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(path.join(front.confDir, 'token'), token + '\n', {mode: 0o600});
    fs.writeFileSync(path.join(front.confDir, 'cookie-generation'), '0\n', {mode: 0o600});
    mesh = await startFront(front.env, front.port, '127.0.0.1', [], undefined, MESH_FORWARD_WEB);

    // nothing listens behind this front: a forwarded request is a 502
    const control = parseResponse((await exchange(front.port,
      `GET /api/portfolio/diff/x HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`)).data);
    assert.equal(control.status, 502, 'the front has no backend');

    const failures: string[] = [];
    let compared = 0;
    for (const v of VECTORS) {
      const request = requestOf(v, token);
      // every vector expects an HTTP response from both: one that cannot be parsed (none at all, say) is a failure,
      // even when the other server's is as bad
      const observe = async (where: Scratch, side: string): Promise<unknown> => {
        const {data} = await exchange(where.port, request, {quiet: 3000});
        try { return normalise(parseResponse(data), where); }
        catch (error) {
          failures.push(`${v.name}: no HTTP response from ${side} (${(error as Error).message}): ` +
            JSON.stringify(data.toString('latin1').slice(0, 200)));
          return undefined;
        }
      };
      const expected = await observe(direct, 'server.py');
      const actual = await observe(front, 'the front');
      compared += 1;
      if (expected === undefined || actual === undefined) continue;
      try { assert.deepEqual(actual, expected); }
      catch { failures.push(`${v.name}:\n  python ${JSON.stringify(expected).slice(0, 700)}\n  front  ${JSON.stringify(actual).slice(0, 700)}`); }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
    assert.equal(compared, VECTORS.length);

    // several requests on one connection: in turn, pipelined, and after a refused oversize body
    const byName = (name: string): Buffer => requestOf(VECTORS.find(v => v.name === name)!, token);
    const sequences: [string, Buffer[], boolean][] = [
      ['in turn', [keepAlive(byName('work: read')), keepAlive(byName('issues: host answers')),
        keepAlive(byName('artifacts: list, host answers')), byName('projects: capabilities')], false],
      ['pipelined', [keepAlive(byName('issues: host answers')), keepAlive(byName('work: read')),
        keepAlive(byName('artifacts: malformed JSON')), byName('projects: by the browser')], true],
      ['after a 413', [keepAlive(byName('projects: 131073 bytes')), keepAlive(byName('issues: 8193 bytes')),
        byName('work: read by the browser')], false],
    ];
    for (const [name, requests, pipelined] of sequences) {
      const observe = async (where: Scratch): Promise<unknown> => {
        const data = pipelined ? (await exchange(where.port, Buffer.concat(requests), {quiet: 3000})).data
          : await conversation(where.port, requests);
        try { return responses(data).map(r => normalise(r, where)); }
        catch (error) { return `unparsed (${(error as Error).message})`; }
      };
      const expected = await observe(direct);
      const actual = await observe(front);
      assert.equal((expected as unknown[]).length, requests.length, `${name}: every request answered by server.py`);
      assert.deepEqual(actual, expected, name);
    }

    // a chunked body whose framing breaks after a complete object: no host call on either side
    const broken = Buffer.from(`POST /api/projects/v1 HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${token}\r\n` +
      'Transfer-Encoding: chunked\r\n\r\n1b\r\n{"op":"project_create","x":1}\r\nzz\r\n\r\n', 'latin1');
    for (const h of hosts) h.ops.length = 0;
    const brokenDirect = (await exchange(direct.port, broken, {quiet: 1500})).data;
    const brokenFront = (await exchange(front.port, broken, {quiet: 1500})).data;
    assert.deepEqual(hosts.map(h => h.ops.filter(op => op !== 'list')), [[], []], 'the host was not called');
    const statusOf = (data: Buffer): number | string => {
      try { return parseResponse(data).status; } catch { return 'no response'; }
    };
    assert.equal(statusOf(brokenFront), statusOf(brokenDirect), 'the same answer to a broken body');

    // the client leaves while a reader waits for the host: the front's reader sees it and gives up
    const slow = keepAlive(requestOf({name: 'slow', method: 'POST', path: '/api/projects/artifacts/v1', auth: 'bearer',
      body: {text: JSON.stringify({boot: '0'.repeat(64), machine_id: 'm1', project_id: 'p-slow', source_id: 's1',
        revision: `cfg1_${'1'.repeat(64)}`, kind: 'artifact-list'})}}, token));
    const sent = Date.now();
    const left = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = net.connect({host: '127.0.0.1', port: front.port}, () => {
        socket.write(slow);
        setTimeout(() => socket.end(), 300);
      });
      socket.on('data', chunk => chunks.push(chunk));
      socket.on('close', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });
    assert.ok(Date.now() - sent < 2500, 'the reader did not wait for the host');
    assert.match(parseResponse(left).body.toString('utf8'), /"code":"reader-disconnected"/);
  } finally {
    await mesh?.stop();
    if (python) await stopServer(python);
    for (const h of hosts) h.server.close();
    removeScratch(direct.scratch);
    removeScratch(front.scratch);
  }
});
