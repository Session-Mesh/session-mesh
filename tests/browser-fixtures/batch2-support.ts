// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What the ported browser tests of batch 2 need from the Python harness (tests/browser/conftest.py and the
// helpers of test_view_compat.py, test_sidebar_menu.py) that tests/terminal-browser-lib.ts does not give:
// the interface text of a catalog key, owner requests, a signed-in context with the options of one test, the
// PTY host's list and a fake PTY host attach stream between the web server and the real native host.
// Nothing here uses the default port or a real configuration directory: TerminalMesh gives each run its own.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page} from 'playwright-core';
import {BROWSER_LOCALE, chromiumLaunchOptions} from '../helpers/browser-launch.ts';
import {encode, request, waitFor} from '../ptyhost-wire-lib.ts';
import {REPO, TerminalMesh} from '../terminal-browser-lib.ts';

export {skip} from '../terminal-browser-lib.ts';
export type {TerminalMesh};

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
const I18N = path.join(REPO, 'static', 'i18n');
type Entry = string | {one?: string; other: string};
const CATALOG: Record<string, Entry> = {
  ...JSON.parse(fs.readFileSync(path.join(I18N, 'en.json'), 'utf8')),
};

/** The interface text of `key` in English, placeholders filled (conftest.ui). */
export function ui(key: string, params: Record<string, string | number> = {}): string {
  const entry = CATALOG[key];
  assert.ok(entry !== undefined, `no interface text for ${key}`);
  const value = typeof entry === 'string' ? entry : (params.n === 1 ? entry.one ?? entry.other : entry.other);
  return value.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

export async function launchBrowser(): Promise<Browser> {
  return chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
}

/** A context signed in with the master token (the cookie of /login), with the options of one test. */
export async function signedContext(browser: Browser, mesh: TerminalMesh, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext({locale: BROWSER_LOCALE, ...options});
  const page = await context.newPage();
  const response = await page.goto(`${mesh.base}/login?token=${encodeURIComponent(mesh.token())}`);
  assert.ok(response && response.status() < 400, 'login');
  await page.close();
  return context;
}

/** goto that refuses anything but a 200 (test_view_compat.goto). */
export async function gotoOk(page: Page, url: string): Promise<void> {
  const response = await page.goto(url);
  assert.equal(response?.status(), 200, `${url}: ${response?.status()}`);
}

const MASTER = (mesh: TerminalMesh): Record<string, string> => ({Authorization: `Bearer ${mesh.token()}`, 'Content-Type': 'application/json'});

/** POST as the owner, expecting 200 (test_sidebar_menu.api). */
export async function ownerPost(mesh: TerminalMesh, route: string, body: unknown): Promise<unknown> {
  const response = await fetch(`${mesh.base}${route}`, {method: 'POST', headers: MASTER(mesh), body: JSON.stringify(body)});
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text === '' ? null : JSON.parse(text);
}

export type HostSession = {name: string; pid: number; created: number; [key: string]: unknown};

/** The PTY host's own session list. */
export async function hostList(mesh: TerminalMesh): Promise<HostSession[]> {
  return await request(mesh.socketPath, {op: 'list'}) as HostSession[];
}

/** End every session of the PTY host, so that the next test of a shared mesh starts from an empty list (a fresh mesh per test in Python). */
export async function killAllSessions(mesh: TerminalMesh): Promise<void> {
  for (const row of await hostList(mesh)) await request(mesh.socketPath, {op: 'kill', name: row.name});
  await waitFor('no session left', 10000, async () => (await hostList(mesh)).length === 0);
}

/** As in batch 0, a listed child can still show an empty or inherited
 * environment. Wait for the fixture marker and propagate read errors. */
export async function readyShellEnvironment(read: () => string): Promise<string> {
  let raw = '';
  await waitFor('shell environment after exec', 5000, () => {
    raw = read();
    return raw.split('\0').some(item => item.startsWith('MESH_SESSION_TOKEN='));
  });
  return raw;
}

async function sessionToken(pid: number): Promise<string> {
  const raw = await readyShellEnvironment(() => fs.readFileSync(`/proc/${pid}/environ`, 'latin1'));
  const found = raw.split('\0').find(item => item.startsWith('MESH_SESSION_TOKEN='));
  assert.ok(found, 'the shell has a session token');
  return found.slice('MESH_SESSION_TOKEN='.length);
}

/** Create a shell session and the agent-side Authorization header of its @self routes. */
export async function shellWithToken(mesh: TerminalMesh, name: string): Promise<Record<string, string>> {
  await ownerPost(mesh, '/api/new', {preset: 'shell', cwd: mesh.home, name});
  const row = (await hostList(mesh)).find(entry => entry.name === name);
  assert.ok(row, `session ${name} listed`);
  return {Authorization: `MeshSession ${await sessionToken(row.pid)}`, 'Content-Type': 'application/json'};
}

/**
 * Close the contexts of a test. Their routes are stopped first: a handler still forwarding a request
 * (route.fetch) when the context closes would otherwise fail after the test ended (conftest.stop_routes).
 */
export async function closeContexts(contexts: BrowserContext[]): Promise<void> {
  for (const context of contexts.splice(0)) {
    for (const page of context.pages()) await page.unrouteAll({behavior: 'ignoreErrors'}).catch(() => undefined);
    await context.unrouteAll({behavior: 'ignoreErrors'}).catch(() => undefined);
    await context.close().catch(() => undefined);
  }
}

export async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

/** A promise settled from outside (asyncio.Event). */
export function gate(): {wait: Promise<void>; open: () => void; isOpen: () => boolean} {
  let open = (): void => undefined;
  let opened = false;
  const wait = new Promise<void>(resolve => { open = () => { opened = true; resolve(); }; });
  return {wait, open, isOpen: () => opened};
}

// ---------------------------------------------------------------- documents of the /view tests (tests/browser/docs.py)

export const STYLE_COLOR = 'rgb(1, 2, 3)';

/** A valid RGB PNG, so naturalWidth is meaningful. */
export function png(width = 4, height = 3): Buffer {
  const chunk = (kind: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({length: width}, () => Buffer.from([0x80, 0x40, 0x20])))]);
  const rows = Buffer.concat(Array.from({length: height}, () => row));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const REPORT_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="assets/style.css"></head>
<body><p class="mark" id="mark">report</p><img id="logo" src="assets/img/logo.png">
<script>document.body.dataset.ran = "1";</script></body></html>
`;
const README_MD = `# Rapport

| a | b |
|---|---|
| 1 | 2 |

- [x] fait
- [ ] à faire

![logo](img/logo.png)

\`\`\`python
def answer():
    return 42
\`\`\`

\`\`\`mermaid
graph TD
  A --> B
\`\`\`
`;

export function writeDoc(directory: string, relpath: string, content: string | Buffer): string {
  const target = path.join(directory, relpath);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, content);
  return target;
}

/** `rep/report.html` with a stylesheet and an image two levels down. */
export function reportDoc(directory: string): string {
  writeDoc(directory, 'rep/assets/style.css', `.mark { color: ${STYLE_COLOR}; }\n`);
  writeDoc(directory, 'rep/assets/img/logo.png', png());
  return writeDoc(directory, 'rep/report.html', REPORT_HTML);
}

export function readmeDoc(directory: string): string {
  writeDoc(directory, 'rep/img/logo.png', png());
  return writeDoc(directory, 'rep/README.md', README_MD);
}

/** A fresh directory under the test home, inside the /view roots (the home_dir fixture). */
export function freshDir(mesh: TerminalMesh): string {
  return fs.mkdtempSync(path.join(mesh.home, 't-'));
}

/** POST /api/view as the owner: how the panel describes a document. */
export async function describeView(mesh: TerminalMesh, target: string): Promise<{url: string; sandbox: string | null}> {
  return await ownerPost(mesh, '/api/view', {target}) as {url: string; sandbox: string | null};
}

/**
 * A loopback reverse proxy in front of the web server that answers /view documents with `policy` as their
 * Content-Security-Policy (the Python test patched view.active_csp in the server process). It is a real network
 * hop: a document fulfilled by the browser's own interception would not be in the loopback address space, and
 * Chromium would then refuse its sub-resources.
 */
export async function policyProxy(upstream: string, policy: string): Promise<{origin: string; close: () => Promise<void>}> {
  const target = new URL(upstream);
  const server = http.createServer((req, res) => {
    const forwarded = http.request({host: target.hostname, port: target.port, method: req.method, path: req.url,
      headers: {...req.headers, host: target.host}}, answer => {
      const headers = {...answer.headers};
      if (req.url?.startsWith('/view/') && req.headers['sec-fetch-dest'] === 'document') headers['content-security-policy'] = policy;
      res.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(res);
    });
    forwarded.on('error', () => res.destroy());
    req.pipe(forwarded);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as net.AddressInfo;
  return {origin: `http://127.0.0.1:${port}`, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })};
}

// ---------------------------------------------------------------- fake PTY host attach stream

type Frame = {kind: string; payload: Buffer};
export type Wire = [kind: string, payload: Buffer];

export type FakeAttachOptions = {
  /** The capabilities the fake host reports in the attach reply (null: none). */
  capabilities: string[] | null;
  /** Whether the fake host acknowledges inputs (the acknowledged_input_v1 protocol). */
  acknowledged: boolean;
  /** Whether the server must ask for input acknowledgement (default: `acknowledged`). */
  expectInputAck?: boolean;
  /** Rewrites each row of the real host's `list` reply before the server sees it. */
  listing?: (session: Record<string, unknown>) => void;
};

/**
 * Stands between the web server and the native PTY host: every connection is piped to the real host, except
 * a `list` (its rows are rewritten by `listing`) and an `attach`/`attach_if` (answered here with an in-memory
 * echo stream, like the Python test's _EchoAttach: the browser and the web relay stay production code).
 * Call after the server runs: the real socket is renamed and the proxy listens on the socket's path.
 */
export class FakeAttach {
  readonly attachments: Wire[][] = [];
  /** Handshakes that broke the fake host's expectations (an assertion in the Python original). */
  readonly violations: string[] = [];
  private readonly options: FakeAttachOptions;
  private readonly clients = new Set<net.Socket>();
  private server: net.Server | null = null;
  private real = '';
  private path = '';

  constructor(options: FakeAttachOptions) {
    this.options = options;
  }

  async install(mesh: TerminalMesh): Promise<void> {
    this.path = mesh.socketPath;
    this.real = `${this.path}.real`;
    fs.renameSync(this.path, this.real);
    this.server = net.createServer(client => this.serve(client));
    await new Promise<void>(resolve => this.server!.listen(this.path, resolve));
  }

  async uninstall(): Promise<void> {
    for (const client of this.clients) client.destroy();
    await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
    fs.rmSync(this.path, {force: true});
    if (fs.existsSync(this.real)) fs.renameSync(this.real, this.path);
  }

  private serve(client: net.Socket): void {
    this.clients.add(client);
    client.on('close', () => this.clients.delete(client));
    client.on('error', () => undefined);
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 5 || buffer.length < 5 + buffer.readUInt32BE(1)) return;
      client.off('data', onData);
      client.pause();
      const length = buffer.readUInt32BE(1);
      const head = buffer.subarray(0, 5 + length);
      const rest = buffer.subarray(5 + length);
      let req: Record<string, unknown> = {};
      try { req = JSON.parse(head.subarray(5).toString('utf8')); } catch { /* piped as it is */ }
      if (req.op === 'list') void this.list(client, head);
      else if (req.op === 'attach' || req.op === 'attach_if') this.attach(client, req, rest);
      else this.pipe(client, head, rest);
    };
    client.on('data', onData);
  }

  private pipe(client: net.Socket, head: Buffer, rest: Buffer): void {
    const upstream = net.createConnection(this.real);
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.write(head);
    if (rest.length) upstream.write(rest);
    client.pipe(upstream);
    upstream.pipe(client);
    client.resume();
  }

  private async list(client: net.Socket, head: Buffer): Promise<void> {
    try {
      const rows = await request(this.real, JSON.parse(head.subarray(5).toString('utf8'))) as Record<string, unknown>[];
      if (this.options.listing) for (const row of rows) this.options.listing(row);
      client.end(encode('C', Buffer.from(JSON.stringify(rows))));
    } catch { client.destroy(); }
  }

  private attach(client: net.Socket, req: Record<string, unknown>, rest: Buffer): void {
    const {capabilities, acknowledged} = this.options;
    const expectAck = this.options.expectInputAck ?? acknowledged;
    const inputAck = req.input_ack_created !== undefined || req.input_ack_id !== undefined
      ? [req.input_ack_created, req.input_ack_id] : null;
    if ((inputAck !== null) !== expectAck) this.violations.push(`input_ack ${inputAck === null ? 'absent' : 'present'}`);
    const record: Wire[] = [];
    this.attachments.push(record);
    const reply: Record<string, unknown> = {ok: true};
    if (acknowledged) reply.input_ack = {created: inputAck?.[0], id: inputAck?.[1]};
    if (capabilities !== null) reply.pty_capabilities = [...capabilities, ...(acknowledged ? ['acknowledged_input_v1'] : [])];
    else if (acknowledged) reply.pty_capabilities = ['acknowledged_input_v1'];
    // Every native attach starts with a replay D frame, even when it is empty.
    client.write(Buffer.concat([encode('C', Buffer.from(JSON.stringify(reply))), encode('D', Buffer.alloc(0))]));
    let pending = Buffer.alloc(0);
    const consume = (chunk: Buffer): void => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
        const size = pending.readUInt32BE(1);
        const frame: Frame = {kind: pending.subarray(0, 1).toString('latin1'), payload: Buffer.from(pending.subarray(5, 5 + size))};
        pending = pending.subarray(5 + size);
        record.push([frame.kind, frame.payload]);
        if (frame.kind === 'D' && !acknowledged) client.write(encode('D', frame.payload));
        if (frame.kind === 'I' && acknowledged) {
          client.write(encode('D', frame.payload.subarray(4)));
          client.write(encode('C', Buffer.from(JSON.stringify({id: inputAck?.[1], created: inputAck?.[0],
            seq: frame.payload.readUInt32BE(0), input_ack: true}))));
        }
      }
    };
    client.on('data', consume);
    client.resume();
    if (rest.length) consume(rest);
  }

  /** The D/H/I frames of every attachment, in order. */
  wire(): Wire[] {
    return this.attachments.flatMap(record => record.filter(([kind]) => kind === 'H' || kind === 'D' || kind === 'I'));
  }
}

export {waitFor};
