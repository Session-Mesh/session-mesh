// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Documents the browser tests write into the temporary home (the TypeScript side of
// tests/browser/docs.py, which is a helper module and holds no test).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const STYLE_COLOR = 'rgb(1, 2, 3)';

/** A valid RGB PNG, so naturalWidth is meaningful. */
export function png(width = 4, height = 3): Buffer {
  const chunk = (kind: string, content: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(kind, 'latin1'), content]);
    const length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(content.length);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({length: width}, () => [0x80, 0x40, 0x20]).flat())]);
  const rows = Buffer.concat(Array.from({length: height}, () => row));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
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

export function write(directory: string, relpath: string, content: string | Buffer): string {
  const file = path.join(directory, relpath);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
  return file;
}

/** `rep/report.html` with a stylesheet and an image two levels down. */
export function report(directory: string): string {
  write(directory, 'rep/assets/style.css', REPORT_CSS);
  write(directory, 'rep/assets/img/logo.png', png());
  return write(directory, 'rep/report.html', REPORT_HTML);
}

export function readme(directory: string, text: string = README_MD): string {
  write(directory, 'rep/img/logo.png', png());
  return write(directory, 'rep/README.md', text);
}
