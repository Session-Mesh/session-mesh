// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {build} from 'esbuild';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = join(root, 'static/public-account-entry.js');
const callbackOutput = join(root, 'static/public-account-callback-bootstrap.js');
const providerOutput = join(root, 'static/public-runner-provider.js');
const check = process.argv.includes('--check');
const result = await build({absWorkingDir: root, entryPoints: ['static/public-account-entry.ts'],
  bundle: true, format: 'esm', legalComments: 'none', minify: true, target: ['es2022'],
  banner: {js: '// SPDX-License-Identifier: AGPL-3.0-or-later\n// Copyright (c) 2026 Atacama <contact@atacama.tech>'},
  outfile: output, write: !check});
if (check) {
  const emitted = result.outputFiles.find(file => file.path === output);
  if (!emitted || !Buffer.from(emitted.contents).equals(await readFile(output)))
    throw new Error('static/public-account-entry.js is stale; run npm run build:public-account');
}
const callbackResult = await build({absWorkingDir: root,
  entryPoints: ['static/public-account-callback-bootstrap.ts'],
  bundle: true, format: 'iife', legalComments: 'none', minify: true, target: ['es2022'],
  banner: {js: '// SPDX-License-Identifier: AGPL-3.0-or-later\n// Copyright (c) 2026 Atacama <contact@atacama.tech>'},
  outfile: callbackOutput, write: !check});
if (check) {
  const emitted = callbackResult.outputFiles.find(file => file.path === callbackOutput);
  if (!emitted || !Buffer.from(emitted.contents).equals(await readFile(callbackOutput)))
    throw new Error('static/public-account-callback-bootstrap.js is stale; run npm run build:public-account');
}
const providerResult = await build({absWorkingDir: root,
  entryPoints: ['static/public-runner-provider.ts'], bundle: true, format: 'iife',
  legalComments: 'none', minify: true, target: ['es2022'],
  banner: {js: '// SPDX-License-Identifier: AGPL-3.0-or-later\n// Copyright (c) 2026 Atacama <contact@atacama.tech>'},
  footer: {js: "/*! Bundled jsQR 1.4.0 (Apache-2.0)\n" + (await readFile(join(root, "node_modules/jsqr/LICENSE"), "utf8")).trim() + "\n*/"},
  outfile: providerOutput, write: !check});
if (check) {
  const emitted = providerResult.outputFiles.find(file => file.path === providerOutput);
  if (!emitted || !Buffer.from(emitted.contents).equals(await readFile(providerOutput)))
    throw new Error('static/public-runner-provider.js is stale; run npm run build:public-account');
}
