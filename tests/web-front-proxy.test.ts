// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// mesh-web's reverse proxy against a scripted backend on its Unix socket: what the backend
// receives byte for byte (hop-by-hop and forwarded fields, framing, one request per connection),
// what the client receives (streaming, truncation, 502, upgrade), and requests built to desync
// a proxy from its backend. The comparison with the real server.py is web-front-differential. The front is
// MESH_FRONT_FORWARD_WEB (mesh-web without the store's owner): its scripted backend answers /api/sessions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {freePort, removeScratch} from './mesh-server-lib.ts';
import {MESH_FORWARD_WEB, accepts, backendSocket, exchange, parseResponse, runtimeDir, sleep, startFront, type Front} from './web-front-lib.ts';

type Backend = {
  // the raw bytes of each backend connection, in order of arrival
  connections: {data: Buffer; closed: boolean}[];
  script: (socket: net.Socket, head: string, received: () => Buffer) => void;
  server: net.Server;
};

function startBackend(socketPath: string): Promise<Backend> {
  const backend: Backend = {connections: [], script: () => {}, server: undefined as unknown as net.Server};
  backend.server = net.createServer(socket => {
    const record = {data: Buffer.alloc(0), closed: false};
    backend.connections.push(record);
    let started = false;
    socket.on('data', chunk => {
      record.data = Buffer.concat([record.data, chunk]);
      const end = record.data.indexOf('\r\n\r\n');
      if (!started && end >= 0) {
        started = true;
        backend.script(socket, record.data.subarray(0, end).toString('latin1'), () => record.data);
      }
    });
    socket.on('close', () => { record.closed = true; });
    socket.on('error', () => {});
  });
  return new Promise(resolve => backend.server.listen(socketPath, () => resolve(backend)));
}

// The owner's master token, written where mesh-web reads it: requests reach the backend only once admitted.
const TOKEN = 'proxy-test-token-'.padEnd(43, 'x');
const auth = (request: string): string => request.replace(/^([^\r\n]*\r\n)/, `$1Authorization: Bearer ${TOKEN}\r\n`);

const reply = (body: string, extra = ''): string =>
  `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

function headFields(head: string): [string, string][] {
  return head.split('\r\n').slice(1).map(line => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon), line.slice(colon + 1).trim()] as [string, string];
  });
}

test('mesh-web relays to its backend socket faithfully', {timeout: 300_000}, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'front-proxy-'));
  const runtime = runtimeDir(scratch);
  const port = await freePort();
  const env = {PATH: process.env.PATH, HOME: scratch, XDG_RUNTIME_DIR: runtime, MESH_PORT: String(port),
    MESH_CONF_DIR: path.join(scratch, 'conf')};
  fs.mkdirSync(env.MESH_CONF_DIR, {mode: 0o700});
  fs.writeFileSync(path.join(env.MESH_CONF_DIR, 'token'), TOKEN + '\n', {mode: 0o600});
  let front: Front | undefined;
  let backend: Backend | undefined;
  try {
    front = await startFront(env, port, '127.0.0.1', [], undefined, MESH_FORWARD_WEB);

    await t.test('no backend: 502 on a connection that stays usable', async () => {
      const request = auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n');
      const {data} = await exchange(port, request + request, {quiet: 500});
      const first = parseResponse(data);
      assert.equal(first.status, 502);
      assert.equal(first.body.toString(), '502: Bad Gateway');
      assert.equal(parseResponse(first.rest).status, 502);
    });

    backend = await startBackend(backendSocket(runtime, port));
    const b = backend;
    const fresh = (): number => { b.connections.length = 0; return 0; };

    await t.test('the head: verbatim but the hop-by-hop fields; one request per backend connection', async () => {
      fresh();
      b.script = socket => socket.end(reply('ok'));
      const request = auth('GET /api/se%73sions?a=1&b=%20 HTTP/1.1\r\nHost: mesh.test\r\nX-One: 1\r\n'
        + 'Connection: keep-alive, X-Drop\r\nKeep-Alive: timeout=5\r\nTE: trailers\r\nX-Drop: secret\r\n'
        + 'Proxy-Connection: keep-alive\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Host: mesh.test\r\n'
        + 'Cookie: a=1\r\nCookie: b=2\r\nX-Two: 2\r\n\r\n');
      const {data} = await exchange(port, request, {quiet: 500});
      const first = parseResponse(data);
      assert.equal(first.status, 200);
      assert.equal(first.body.toString(), 'ok');
      // a keep-alive connection carries several requests, each on its own backend connection
      const plain = auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n');
      const again = await exchange(port, plain + plain, {quiet: 500});
      assert.equal(parseResponse(parseResponse(again.data).rest).status, 200);
      assert.equal(b.connections.length, 3, 'each request on its own backend connection');
      const head = b.connections[0]!.data.toString('latin1');
      assert.equal(head.split('\r\n')[0], 'GET /api/se%73sions?a=1&b=%20 HTTP/1.1');
      assert.deepEqual(headFields(head.slice(0, head.indexOf('\r\n\r\n'))), [
        // a name listed in Connection still reaches the backend: it decides on the same fields as the front
        ['Authorization', `Bearer ${TOKEN}`], ['Host', 'mesh.test'], ['X-One', '1'], ['X-Drop', 'secret'],
        ['X-Forwarded-Proto', 'https'], ['X-Forwarded-Host', 'mesh.test'],
        ['Cookie', 'a=1'], ['Cookie', 'b=2'], ['X-Two', '2'], ['Connection', 'close']]);
    });

    await t.test('security fields named in Connection are never removed', {timeout: 10_000}, async () => {
      fresh();
      b.script = socket => socket.end(reply('ok'));
      const request = auth('POST /api/stat HTTP/1.1\r\nHost: mesh.test\r\nConnection: origin, sec-fetch-site, cookie, host, authorization\r\n'
        + 'Origin: http://mesh.test\r\nSec-Fetch-Site: same-origin\r\nCookie: c=1\r\nContent-Length: 0\r\n\r\n');
      await exchange(port, request, {quiet: 500});
      const head = b.connections[0]!.data.toString('latin1');
      const names = headFields(head.slice(0, head.indexOf('\r\n\r\n'))).map(([n]) => n.toLowerCase());
      for (const name of ['origin', 'sec-fetch-site', 'cookie', 'host', 'authorization']) assert.ok(names.includes(name), `${name} in ${head}`);
    });

    await t.test('request bodies: length kept, chunked re-chunked, bytes identical', async () => {
      fresh();
      b.script = (socket, head, received) => {
        const wait = setInterval(() => {
          const data = received();
          if (/content-length: 11/i.test(head) ? data.length >= data.indexOf('\r\n\r\n') + 4 + 11
            : data.includes('\r\n0\r\n\r\n')) {
            clearInterval(wait);
            socket.end(reply('done'));
          }
        }, 10);
      };
      await exchange(port, auth('POST /api/stat HTTP/1.1\r\nHost: h\r\nContent-Length: 11\r\n\r\nhello world'), {quiet: 500});
      const fixed = b.connections[0]!.data.toString('latin1');
      assert.match(fixed, /\r\nContent-Length: 11\r\nConnection: close\r\n\r\nhello world$/);
      assert.equal(fixed.match(/content-length:/gi)?.length, 1, 'one Content-Length');
      fresh();
      await exchange(port, auth('POST /api/stat HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: t\r\n\r\n'), {quiet: 500});
      const chunked = b.connections[0]!.data.toString('latin1');
      const body = chunked.slice(chunked.indexOf('\r\n\r\n') + 4);
      assert.match(chunked, /\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n/);
      assert.ok(body.endsWith('\r\n0\r\n\r\n'), 'the last chunk, no trailer');
      const decoded = parseResponse(Buffer.from(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body}`, 'latin1'));
      assert.equal(decoded.body.toString(), 'hello world', 'the chunks carry the same bytes');
    });

    await t.test('request streaming: the backend gets the body as it comes, beyond 1 MiB', {timeout: 30_000}, async () => {
      // a relayed route may carry a body up to the front's bound (api_transcribe relays its body unbounded): the front must not stop a body at its own 1 MiB, nor
      // hold it until it is complete.
      fresh();
      const size = 3 * 1024 * 1024;
      const first = Buffer.alloc(64 * 1024, 'a');
      const rest = Buffer.alloc(size - first.length, 'b');
      const bodyOf = (data: Buffer): Buffer => { const end = data.indexOf("\r\n\r\n"); return end < 0 ? Buffer.alloc(0) : data.subarray(end + 4); };
      b.script = (socket, _head, received) => {
        const wait = setInterval(() => {
          if (bodyOf(received()).length >= size) { clearInterval(wait); socket.end(reply('stored')); }
        }, 10);
      };
      const result = await new Promise<{early: number; response: string}>((resolve, reject) => {
        const s = net.connect({host: '127.0.0.1', port}, async () => {
          let early = 0;
          let got = '';
          s.on('data', c => { got += c; });
          s.on('end', () => resolve({early, response: got}));
          s.write(auth(`POST /api/transcribe HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\nConnection: close\r\n\r\n`));
          s.write(first);
          // the first piece reaches the backend before the client sends the rest
          for (let i = 0; i < 200 && early < first.length; i++) {
            await sleep(10);
            early = b.connections[0] ? bodyOf(b.connections[0].data).length : 0;
          }
          s.write(rest);
        });
        s.on('error', reject);
      });
      assert.equal(result.early, first.length, 'the first piece was relayed before the rest was sent');
      assert.equal(parseResponse(Buffer.from(result.response, 'latin1')).status, 200, result.response.slice(0, 200));
      const body = bodyOf(b.connections[0]!.data);
      assert.equal(body.length, size, 'every byte reached the backend');
      assert.ok(body.subarray(0, first.length).equals(first) && body.subarray(first.length).equals(rest));
    });

    await t.test('without the owner\'s credential a body is read whole before the backend is called', {timeout: 30_000}, async () => {
      // POST /login is public: a slow or large body there must not hold a backend connection
      fresh();
      b.script = (socket, head, received) => {
        const wait = setInterval(() => {
          if (received().length >= received().indexOf('\r\n\r\n') + 4 + 11) { clearInterval(wait); socket.end(reply('done')); }
        }, 10);
      };
      const s = net.connect({host: '127.0.0.1', port});
      s.on('error', () => {});
      let got = '';
      s.on('data', c => { got += c; });
      await new Promise(resolve => s.once('connect', resolve));
      s.write('POST /login HTTP/1.1\r\nHost: h\r\nContent-Length: 11\r\nConnection: close\r\n\r\nhello');
      await sleep(300);
      assert.equal(b.connections.length, 0, 'no backend connection while the body is incomplete');
      s.write(' world');
      for (let i = 0; i < 200 && !got.includes('done'); i++) await sleep(10);
      s.destroy();
      assert.equal(parseResponse(Buffer.from(got, 'latin1')).status, 200, got);
      assert.match(b.connections[0]!.data.toString('latin1'), /\r\n\r\nhello world$/);
      fresh();
      const big = await exchange(port, `POST /login HTTP/1.1\r\nHost: h\r\nContent-Length: ${2 * 1024 * 1024}\r\nConnection: close\r\n\r\n`
        + 'x'.repeat(2 * 1024 * 1024), {quiet: 1000});
      assert.equal(parseResponse(big.data).status, 413);
      assert.equal(b.connections.length, 0, 'a body above 1 MiB without the owner never reaches the backend');
    });

    await t.test('a truncated chunked body never reaches the backend as complete', async () => {
      fresh();
      b.script = () => {};
      await exchange(port, auth('POST /api/stat HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel'), {quiet: 300, end: true});
      await sleep(300);
      const sent = b.connections[0]!.data.toString('latin1');
      assert.ok(!sent.includes('\r\n0\r\n\r\n'), sent);
      assert.equal(b.connections[0]!.closed, true, 'the backend connection is ended');
    });

    await t.test('a malformed chunked body: 400, and the backend never sees its end', {timeout: 10_000}, async () => {
      fresh();
      b.script = () => {};
      const {data, closed} = await exchange(port, auth('POST /api/stat HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nhello\r\n0\r\n\r\n'), {quiet: 1000});
      assert.equal(parseResponse(data).status, 400);
      assert.equal(closed, true);
      await sleep(200);
      assert.ok(!b.connections[0]!.data.toString('latin1').includes('\r\n0\r\n\r\n'));
    });

    await t.test('a malformed body on /ws or /static: 400 before any handler, as aiohttp', {timeout: 10_000}, async () => {
      // the front's own routes read their body before the handler (buffered), as aiohttp's parser does
      for (const target of ['/static', '/static/app.js', '/ws/x']) {
        const {data, closed} = await exchange(port, auth(`GET ${target} HTTP/1.1\r\nHost: h\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 7).toString('base64')}\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nhello\r\n0\r\n\r\n`), {quiet: 1000});
        assert.equal(parseResponse(data).status, 400, target);
        assert.equal(closed, true, target);
      }
    });

    await t.test('Expect: 100-continue is answered before the body is read', {timeout: 10_000}, async () => {
      fresh();
      b.script = (socket, head, received) => {
        const wait = setInterval(() => {
          if (received().length >= received().indexOf('\r\n\r\n') + 4 + 2) { clearInterval(wait); socket.end('HTTP/1.1 100 Continue\r\n\r\n' + reply('done')); }
        }, 10);
      };
      const seen = await new Promise<string>((resolve, reject) => {
        const s = net.connect({host: '127.0.0.1', port}, () =>
          s.write(auth('POST /api/stat HTTP/1.1\r\nHost: h\r\nExpect: 100-continue\r\nContent-Length: 2\r\nConnection: close\r\n\r\n')));
        let got = '';
        s.on('data', c => { got += c; if (got === 'HTTP/1.1 100 Continue\r\n\r\n') s.write('{}'); });
        s.on('end', () => resolve(got));
        s.on('error', reject);
      });
      assert.ok(seen.startsWith('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\n'), seen);
      assert.equal(seen.split('100 Continue').length, 2, 'one interim response');
    });

    await t.test('desync attempts are refused before the backend', async () => {
      fresh();
      b.script = socket => socket.end(reply('ok'));
      for (const smuggle of [
        'POST /api/stat HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: h\r\n\r\n',
        'POST /api/stat HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhelloGET /smuggled HTTP/1.1\r\nHost: h\r\n\r\n',
        'POST /api/stat HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked, identity\r\n\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: h\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: h\r\nX: a\nGET /smuggled HTTP/1.1\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: h\r\n X-Folded: 1\r\n\r\n',
        'GET /\x01 HTTP/1.1\r\nHost: h\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: h\r\nHost: i\r\n\r\n',
      ]) {
        const {data} = await exchange(port, auth(smuggle), {quiet: 500});
        assert.equal(parseResponse(data).status, 400, JSON.stringify(smuggle));
      }
      assert.equal(b.connections.length, 0, 'nothing reached the backend');
      // a request inside a body stays body bytes
      const inner = 'GET /smuggled HTTP/1.1\r\nHost: h\r\n\r\n';
      await exchange(port, auth(`POST /api/stat HTTP/1.1\r\nHost: h\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`), {quiet: 500});
      assert.equal(b.connections.length, 1);
      assert.equal(b.connections[0]!.data.toString('latin1').split('\r\n')[0], 'POST /api/stat HTTP/1.1');
    });

    await t.test('response streaming: each piece is relayed as it comes', async () => {
      fresh();
      b.script = socket => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n');
        socket.write('7\r\nevent 1\r\n');
        setTimeout(() => socket.end('7\r\nevent 2\r\n0\r\n\r\n'), 1500);
      };
      const started = Date.now();
      const first = await new Promise<number>((resolve, reject) => {
        const s = net.connect({host: '127.0.0.1', port}, () => s.write(auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n')));
        let seen = '';
        s.on('data', c => { seen += c; if (seen.includes('event 1')) { resolve(Date.now() - started); s.destroy(); } });
        s.on('error', reject);
      });
      assert.ok(first < 1000, `the first event came after ${first} ms`);
      fresh();
      const {data} = await exchange(port, auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n'), {quiet: 2500});
      const parsed = parseResponse(data);
      assert.equal(parsed.body.toString(), 'event 1event 2');
      assert.equal(parsed.headers.find(([n]) => n === 'transfer-encoding')?.[1], 'chunked');
    });

    await t.test('a backend that dies inside its body: the client sees a truncation', async () => {
      fresh();
      b.script = socket => { socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\npartial'); setTimeout(() => socket.destroy(), 100); };
      const fixed = await exchange(port, auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n'), {quiet: 1500});
      assert.equal(fixed.closed, true);
      assert.throws(() => parseResponse(fixed.data), /truncated body/);
      b.script = socket => { socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\npartial\r\n'); setTimeout(() => socket.destroy(), 100); };
      const chunked = await exchange(port, auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n'), {quiet: 1500});
      assert.equal(chunked.closed, true);
      assert.throws(() => parseResponse(chunked.data), /truncated chunked body/);
      // a chunk not followed by its CRLF is a broken body, never relayed as complete
      b.script = socket => socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\npartialXX\r\n0\r\n\r\n');
      const unframed = await exchange(port, auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n'), {quiet: 1500});
      assert.equal(unframed.closed, true);
      assert.throws(() => parseResponse(unframed.data), /truncated chunked body/);
    });

    await t.test('interim responses are skipped; HEAD and 304 have no body; HTTP/1.0 gets a close-delimited body', async () => {
      fresh();
      b.script = socket => socket.end('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n' + reply('final'));
      assert.equal(parseResponse((await exchange(port, auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n'), {quiet: 500})).data).body.toString(), 'final');
      b.script = socket => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n');
      const head = await exchange(port, auth('HEAD /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n').repeat(2), {quiet: 500});
      const one = parseResponse(head.data, true);
      assert.equal(one.headers.find(([n]) => n === 'content-length')?.[1], '100');
      assert.equal(parseResponse(one.rest, true).status, 200, 'the connection carried a second request');
      b.script = socket => socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n');
      const old = await exchange(port, auth('GET /api/sessions HTTP/1.0\r\nHost: h\r\n\r\n'), {quiet: 1000});
      assert.equal(old.closed, true);
      const parsed = parseResponse(old.data);
      assert.equal(parsed.body.toString(), 'abc');
      assert.equal(parsed.headers.find(([n]) => n === 'transfer-encoding'), undefined);
    });

    // /ws/<name> is the front's own (web-front-terminal); any other route an upgrade reaches is tunnelled
    await t.test('upgrade: the 101 and the bytes both ways', {timeout: 10_000}, async () => {
      fresh();
      b.script = (socket, head, received) => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n');
        let at = head.length + 4;
        const echo = (): void => { const data = received(); if (data.length > at) { socket.write(data.subarray(at)); at = data.length; } };
        echo();
        socket.on('data', echo);
      };
      const result = await new Promise<string>((resolve, reject) => {
        const s = net.connect({host: '127.0.0.1', port}, () =>
          s.write(auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: k\r\n\r\nearly')));
        let seen = '';
        s.on('data', c => {
          seen += c;
          if (seen.endsWith('early')) s.write('late');
          if (seen.endsWith('earlylate')) { s.end(); }
        });
        s.on('end', () => resolve(seen));
        s.on('error', reject);
      });
      assert.match(result, /^HTTP\/1\.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n/);
      assert.ok(result.endsWith('\r\n\r\nearlylate'));
      const head = b.connections[0]!.data.toString('latin1');
      assert.match(head, /\r\nUpgrade: websocket\r\n/);
      assert.match(head, /\r\nConnection: upgrade, close\r\n\r\n/);
      assert.equal(head.match(/\r\nconnection:/gi)?.length, 1, 'one Connection field');
    });

    await t.test('a client that leaves ends the backend connection', async () => {
      fresh();
      b.script = socket => socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
      const s = net.connect({host: '127.0.0.1', port}, () => s.write(auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n')));
      s.on('error', () => {});
      await sleep(300);
      assert.equal(b.connections[0]?.closed, false);
      s.end();
      for (let i = 0; i < 40 && !b.connections[0]!.closed; i += 1) await sleep(25);
      assert.equal(b.connections[0]!.closed, true);
    });

    await t.test('a slow reader of a large download: bounded memory, every byte', async () => {
      fresh();
      const size = 64 * 1024 * 1024;
      b.script = socket => {
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${size}\r\n\r\n`);
        const block = Buffer.alloc(1024 * 1024, 0x61);
        let sent = 0;
        const pump = (): void => {
          while (sent < size) { sent += block.length; if (!socket.write(block)) { socket.once('drain', pump); return; } }
          socket.end();
        };
        pump();
      };
      const rss = (): number => Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${front!.child.pid}/status`, 'utf8'))![1]) * 1024;
      const linux = fs.existsSync(`/proc/${front!.child.pid}/status`);
      const before = linux ? rss() : 0;
      let received = 0;
      let peak = 0;
      await new Promise<void>((resolve, reject) => {
        const s = net.connect({host: '127.0.0.1', port}, () => s.write(auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n')));
        s.pause();
        setTimeout(() => {
          if (linux) peak = rss();
          s.resume();
        }, 2000);
        s.on('data', c => { received += c.length; });
        s.on('end', resolve);
        s.on('error', reject);
      });
      assert.ok(received > size, `received ${received}`);
      if (linux) assert.ok(peak - before < 16 * 1024 * 1024, `the front grew by ${peak - before} bytes while the reader paused`);
    });

    await t.test('idle connections do not starve a new request', {timeout: 30_000}, async () => {
      fresh();
      b.script = socket => socket.end(reply('ok'));
      const idle: net.Socket[] = [];
      const open = (first?: string): net.Socket => {
        const s = net.connect({host: '127.0.0.1', port}, () => { if (first) s.write(first); });
        s.on('error', () => {});
        s.on('data', () => {});
        idle.push(s);
        return s;
      };
      // 300 bare connections, and 300 that sent one request and then stayed idle on keep-alive
      for (let i = 0; i < 300; i += 1) open();
      for (let i = 0; i < 300; i += 1) open(auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n'));
      await sleep(1000);
      const started = Date.now();
      const {data} = await exchange(port, auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n'), {quiet: 10_000});
      const waited = Date.now() - started;
      assert.equal(parseResponse(data).status, 200);
      assert.ok(waited < 2000, `a new request waited ${waited} ms behind 600 idle connections`);
      for (const s of idle) s.destroy();
      await sleep(300);
      assert.equal(await accepts(port), true);
      assert.equal(front!.child.exitCode, null);
    });

    await t.test('a flood of connections that prove nothing keeps neither an owner\'s connection nor a new one out', {timeout: 60_000}, async t => {
      // A descriptor limit of 256 gives 64 places, 16 of them reserved to connections that proved the owner.
      const prlimit = ['/usr/bin/prlimit', '/bin/prlimit'].find(p => fs.existsSync(p));
      if (!prlimit) { t.skip('no prlimit'); return; }
      const smallPort = await freePort();
      const small = await startFront({...env, MESH_PORT: String(smallPort)}, smallPort, '127.0.0.1', [prlimit, '--nofile=256:256', '--'], undefined, MESH_FORWARD_WEB);
      const sockets: net.Socket[] = [];
      try {
        // the owner's connection, kept alive (no backend on this port: 502, keep-alive)
        const owner = net.connect({host: '127.0.0.1', port: smallPort});
        sockets.push(owner);
        owner.on('error', () => {});
        let ownerData = '';
        owner.on('data', c => { ownerData += c; });
        await new Promise(resolve => owner.once('connect', resolve));
        const ask = auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\n\r\n');
        owner.write(ask);
        for (let i = 0; i < 100 && !ownerData.includes('502: Bad Gateway'); i++) await sleep(10);
        assert.match(ownerData, /^HTTP\/1.1 502/);
        // 200 connections that send nothing: about three times the places
        for (let i = 0; i < 200; i += 1) {
          const s = net.connect({host: '127.0.0.1', port: smallPort});
          s.on('error', () => {});
          s.on('data', () => {});
          sockets.push(s);
          await new Promise(resolve => s.once('connect', resolve));
        }
        await sleep(300);
        ownerData = '';
        owner.write(ask);
        for (let i = 0; i < 200 && !ownerData.includes('502: Bad Gateway'); i++) await sleep(10);
        assert.match(ownerData, /^HTTP\/1.1 502/, 'the owner\'s connection was kept');
        const {data} = await exchange(smallPort, auth('GET /api/sessions HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n'), {quiet: 3000});
        assert.equal(parseResponse(data).status, 502, 'a new connection is served');
      } finally {
        for (const s of sockets) s.destroy();
        await small.stop();
      }
    });
  } finally {
    await front?.stop();
    await new Promise<void>(resolve => backend ? backend.server.close(() => resolve()) : resolve());
    removeScratch(scratch);
  }
});
