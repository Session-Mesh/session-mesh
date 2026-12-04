// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The shared fixtures of the ported Python browser tests (tests/browser/conftest.py and the helpers
// of test_view_compat.py): a throwaway mesh (PTY host, server and Chromium, from
// terminal-browser-lib.ts) with the extras those tests used, none of which touches the default port
// or a real configuration directory:
//  - ui(): interface text from static/i18n/en.json (the suite runs in English);
//  - Batch0Mesh: sign-in, contexts that record dialogs, calls with the master or a session token,
//    /api/view URLs, the shell session tokens, the documents the tests write under the scratch home;
//  - Sink: a request recorder on another port, the target of the exfiltration tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import type {Browser, BrowserContext, BrowserContextOptions, Page} from 'playwright-core';
import {BROWSER_LOCALE} from '../helpers/browser-launch.ts';
import {request as hostRequest} from '../ptyhost-wire-lib.ts';
import {REPO, TerminalMesh} from '../terminal-browser-lib.ts';

export {skip} from '../terminal-browser-lib.ts';

// ---------------------------------------------------------------- interface text

const catalog: Record<string, unknown> = JSON.parse(fs.readFileSync(path.join(REPO, 'static', 'i18n', 'en.json'), 'utf8'));

/** The English interface text of `key`, placeholders filled; a plural entry follows `n`. */
export function ui(key: string, params: Record<string, string | number> = {}): string {
  let value = catalog[key];
  assert.ok(value !== undefined, `no interface text ${key}`);
  if (typeof value === 'object' && value !== null) {
    const forms = value as {one?: string; other: string};
    value = params.n === 1 && forms.one !== undefined ? forms.one : forms.other;
  }
  return (value as string).replace(/\{(\w+)\}/g, (whole, name: string) => name in params ? String(params[name]) : whole);
}

// ---------------------------------------------------------------- the documents the tests write

export const STYLE_COLOR = 'rgb(1, 2, 3)';

/** A valid RGB PNG, so naturalWidth is meaningful. */
export function png(width = 4, height = 3): Buffer {
  const crcTable = Array.from({length: 256}, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (data: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of data) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (kind: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({length: width}, () => Buffer.from([0x80, 0x40, 0x20])))]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({length: height}, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

export const REPORT_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="assets/style.css"></head>
<body><p class="mark" id="mark">report</p><img id="logo" src="assets/img/logo.png">
<script>document.body.dataset.ran = "1";</script></body></html>
`;
export const REPORT_CSS = `.mark { color: ${STYLE_COLOR}; }\n`;
export const README_MD = `# Rapport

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

/** Write a document (string or bytes) under `directory`, creating its folders; returns its path. */
export function writeDoc(directory: string, relpath: string, content: string | Buffer): string {
  const target = path.join(directory, relpath);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, content);
  return target;
}

/** `rep/report.html` with a stylesheet and an image two levels down. */
export function reportDoc(directory: string): string {
  writeDoc(directory, 'rep/assets/style.css', REPORT_CSS);
  writeDoc(directory, 'rep/assets/img/logo.png', png());
  return writeDoc(directory, 'rep/report.html', REPORT_HTML);
}

export function readmeDoc(directory: string, text = README_MD): string {
  writeDoc(directory, 'rep/img/logo.png', png());
  return writeDoc(directory, 'rep/README.md', text);
}

// ---------------------------------------------------------------- the sink

/** Records every request it receives; a document must never reach it. */
export class Sink {
  hits: string[] = [];
  private readonly server = http.createServer((req, res) => {
    this.hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, {'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain'});
    res.end('sink');
  });
  port = 0;
  get origin(): string { return `http://127.0.0.1:${this.port}`; }
  async start(): Promise<this> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
  /** Wait `waitMs` (a blocked request is given that long to show up), then require silence. */
  async assertUntouched(waitMs = 1000): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, waitMs));
    assert.deepEqual(this.hits, [], `the document reached the sink: ${this.hits}`);
  }
}

// ---------------------------------------------------------------- the mesh

export type DialogPage = Page & {dialogs: string[]};
export type Auth = {master: true} | {session: string} | {cookie: true} | {none: true};

/**
 * A mesh with a native PTY host, the server and a browser, plus what the Python tests got from the
 * conftest fixtures. Start one per test (the Python `mesh` fixture was per test) or per file when the
 * test keeps no state in the server.
 */
export class Batch0Mesh extends TerminalMesh {
  private readonly contexts = new Set<BrowserContext>();

  private get chromium(): Browser { return (this as unknown as {browser: Browser}).browser; }

  /** The server's cookie generation file (the Python `server.GENERATION_FILE`). */
  get generationFile(): string { return path.join(this.home, '.config', 'session-mesh', 'cookie-generation'); }

  /** The current cookie generation, read from its file as the server writes it. */
  generation(): number { return Number(fs.readFileSync(this.generationFile, 'utf8').trim()); }

  /** A directory under the scratch home, inside the /view roots (the `home_dir` fixture). */
  homeDir(): string { return fs.mkdtempSync(path.join(this.home, 't-')); }

  /** A browser context that speaks English, like the Python `localized` browser; closed by `stop`. */
  async context(options: BrowserContextOptions = {}): Promise<BrowserContext> {
    const context = await this.chromium.newContext({locale: BROWSER_LOCALE, ...options});
    this.contexts.add(context);
    context.on('close', () => this.contexts.delete(context));
    return context;
  }

  /** A page that dismisses dialogs and records their messages in `page.dialogs` (the `page` fixture). */
  async page(options: BrowserContextOptions = {}): Promise<DialogPage> {
    const page = await (await this.context(options)).newPage() as DialogPage;
    page.dialogs = [];
    page.on('dialog', dialog => { page.dialogs.push(dialog.message()); void dialog.dismiss(); });
    return page;
  }

  /** Sign a context in the way the Python tests set the cookie: through /login?token=. */
  async signInContext(context: BrowserContext): Promise<void> {
    const page = await context.newPage();
    const response = await page.goto(`${this.base}/login?token=${encodeURIComponent(this.token())}`);
    assert.ok(response && response.ok(), `login: ${response?.status()}`);
    await page.close();
  }

  /** Close every page's routes before the server stops, then everything. */
  override async stop(): Promise<void> {
    for (const context of [...this.contexts]) {
      for (const page of context.pages()) await page.unrouteAll({behavior: 'ignoreErrors'}).catch(() => {});
      await context.unrouteAll({behavior: 'ignoreErrors'}).catch(() => {});
      await context.close().catch(() => {});
    }
    await super.stop();
  }

  authorization(auth: Auth): Record<string, string> {
    if ('master' in auth) return {Authorization: `Bearer ${this.token()}`};
    if ('session' in auth) return {Authorization: `MeshSession ${auth.session}`};
    if ('cookie' in auth) return {Cookie: `mesh_auth=${this.token()}`};
    return {};
  }

  /** A JSON call on the server; the response is returned, not checked. */
  async call(method: string, route: string, body?: unknown, auth: Auth = {master: true}): Promise<Response> {
    return fetch(`${this.base}${route}`, {method, headers: {...this.authorization(auth),
      ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body)});
  }

  /** A JSON call that must answer 200; returns its JSON body. */
  async ok<T = unknown>(method: string, route: string, body?: unknown, auth: Auth = {master: true}): Promise<T> {
    const response = await this.call(method, route, body, auth);
    assert.equal(response.status, 200, `${method} ${route}: ${await response.clone().text()}`);
    return await response.json() as T;
  }

  /** Create a shell session through /api/new (as the Python tests did). */
  async start_shell(name: string, cwd = this.home): Promise<void> {
    const response = await this.call('POST', '/api/new', {preset: 'shell', cwd, name});
    assert.equal(response.status, 200, await response.text());
  }

  /** The sessions the PTY host lists. */
  async hostList(): Promise<{name: string; pid: number; created: number}[]> {
    return await hostRequest(this.socketPath, {op: 'list'}) as {name: string; pid: number; created: number}[];
  }

  async hostKill(name: string): Promise<unknown> { return hostRequest(this.socketPath, {op: 'kill', name}); }

  /** The MESH_SESSION_TOKEN the shell of session `name` really holds. The host lists the child
   * once its exec has closed the close-on-exec descriptors, which is before the kernel has set up
   * the new environment: /proc can briefly show an empty one, so it is read again until the token
   * appears (a few seconds at most). */
  async sessionToken(name: string): Promise<string> {
    const session = (await this.hostList()).find(entry => entry.name === name);
    assert.ok(session, `no session ${name}`);
    const deadline = Date.now() + 5000;
    for (;;) {
      const raw = fs.readFileSync(`/proc/${session.pid}/environ`, 'latin1').split('\0');
      const entry = raw.find(item => item.startsWith('MESH_SESSION_TOKEN='));
      if (entry) return entry.slice('MESH_SESSION_TOKEN='.length);
      assert.ok(Date.now() < deadline, `session ${name} holds no token`);
      await new Promise(done => setTimeout(done, 50));
    }
  }

  /** The /view URL of `target`, obtained only the way clients get one: POST /api/view. */
  async viewUrl(target: string): Promise<string> {
    const described = await this.ok<{url: string}>('POST', '/api/view', {target});
    return this.base + described.url;
  }
}

/** goto that requires a 200. */
export async function goto(page: Page, url: string): Promise<void> {
  const response = await page.goto(url);
  assert.ok(response, `${url}: no response`);
  assert.equal(response.status(), 200, `${url}: ${response.status()}`);
}
