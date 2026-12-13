// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {build} from 'esbuild';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, 'static/account-host-connector.js');
const check = process.argv.includes('--check');
const result = await build({absWorkingDir: root, entryPoints: ['static/account-host-connector.ts'],
  bundle: true, format: 'esm', legalComments: 'none', minify: true, target: ['es2022'],
  banner: {js: '// SPDX-License-Identifier: AGPL-3.0-or-later\n// Copyright (c) 2026 Atacama <contact@atacama.tech>'},
  outfile: output, write: !check});
if (check) {
  const emitted = result.outputFiles.find(file => file.path === output);
  if (!emitted || !Buffer.from(emitted.contents).equals(await readFile(output)))
    throw new Error('static/account-host-connector.js is stale; run npm run build:account-host');
}
