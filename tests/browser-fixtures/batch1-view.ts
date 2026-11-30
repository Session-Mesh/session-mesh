// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// What the /view browser tests share (ports of tests/browser/docs.py and of the sink and
// page fixtures of tests/browser/conftest.py): a throwaway server.py, a request "sink" playing
// the exfiltration target on another port, documents written under its HOME, and Chromium pages
// that record and dismiss dialogs. Nothing here uses the default port or a real config dir.
import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {chromium, type Browser, type Page} from 'playwright-core';
import {chromiumLaunchOptions} from '../helpers/browser-launch.ts';
import {type Mesh, startMesh} from '../mesh-server-lib.ts';

const CHROMIUM = process.env.MESH_CHROMIUM ?? '';
export const QUIET_WAIT_MS = 1000;   // how long a blocked request is given to show up at the sink
export const STYLE_COLOR = 'rgb(1, 2, 3)';

/** Records every request it receives; a document must never reach it. */
export class Sink {
  readonly hits: string[] = [];
  private readonly server = http.createServer((request, response) => {
    this.hits.push(`${request.method} ${request.url}`);
    response.writeHead(200, {'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain'});
    response.end('sink');
  });
  origin = '';

  async start(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  reset(): void { this.hits.length = 0; }

  async assertUntouched(wait = QUIET_WAIT_MS): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, wait));
    assert.deepEqual(this.hits, [], `the document reached the sink: ${JSON.stringify(this.hits)}`);
  }
}

/** A valid RGB PNG, so naturalWidth is meaningful. */
export function png(width = 4, height = 3): Buffer {
  const crcTable = Array.from({length: 256}, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (data: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of data) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (kind: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({length: width}, () => [0x80, 0x40, 0x20]).flat())]);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({length: height}, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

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

/** Two views of a throwaway mesh: documents under its HOME and the page that opens them. */
export class ViewLab {
  mesh!: Mesh;
  browser!: Browser;
  readonly sink = new Sink();
  private counter = 0;

  async start(prefix: string): Promise<void> {
    this.mesh = await startMesh(prefix);
    await this.sink.start();
    this.browser = await chromium.launch(chromiumLaunchOptions(CHROMIUM, ['--no-sandbox', '--mute-audio']));
  }

  async stop(): Promise<void> {
    await this.browser?.close();
    await this.sink.stop();
    await this.mesh?.stop();
  }

  /** A document of this test's own directory under HOME (inside the /view roots). */
  write(relpath: string, content: string | Buffer): string {
    const file = path.join(this.mesh.home, `t-${this.counter}`, relpath);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content);
    return file;
  }

  readme(text = README_MD): string {
    this.write('rep/img/logo.png', png());
    return this.write('rep/README.md', text);
  }

  /** Start a new test: an empty sink and a fresh directory for its documents. */
  next(): void {
    this.counter += 1;
    this.sink.reset();
  }

  /** The signed /view URL of a file, as the interface asks the server for it. */
  async url(target: string): Promise<string> {
    const response = await fetch(`${this.mesh.base}/api/view`, {method: 'POST',
      headers: {Authorization: `Bearer ${this.mesh.token()}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({target})});
    if (response.status !== 200) throw new Error(`/api/view ${response.status}: ${await response.text()}`);
    return this.mesh.base + ((await response.json()) as {url: string}).url;
  }

  /** A page with no session: every dialog it raises is recorded and dismissed. */
  async page(): Promise<{page: Page; dialogs: string[]; close: () => Promise<void>}> {
    const context = await this.browser.newContext({locale: 'en-US'});
    const page = await context.newPage();
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    return {page, dialogs, close: () => context.close()};
  }
}
