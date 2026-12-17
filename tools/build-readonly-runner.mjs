// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {build} from 'esbuild';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {formatInventory, packagesFromMetafile} from './third-party/board-inventory.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const outputPath = join(root, 'static/vendor/readonly-runner.cjs');
const inventoryPath = join(root, 'static/vendor/readonly-runner-packages.json');
const result = await build({
  absWorkingDir: root,
  entryPoints: ['backend/readonly-runner/runner.ts'],
  outfile: 'static/vendor/readonly-runner.cjs',
  bundle: true,
  // Keep unrelated web translations out of the committed runner bundle.
  plugins: [{
    name: 'runner-messages',
    setup(builder) {
      builder.onLoad({filter: /[\\/]static[\\/]i18n[\\/](en|fr)\.json$/}, async ({path}) => {
        const messages = JSON.parse(await readFile(path, 'utf8'));
        const keys = Object.keys(messages).filter(key => key.startsWith('runnerPairing.')).sort();
        if (!keys.length) throw new Error('Missing runner messages');
        return {loader: 'json', contents: JSON.stringify(Object.fromEntries(keys.map(key => [key, messages[key]])))};
      });
    },
  }],
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  minify: true,
  legalComments: 'none',
  banner: {js: '// SPDX-License-Identifier: AGPL-3.0-or-later'},
  metafile: true,
  write: false,
  logLevel: 'silent',
});
const output = result.outputFiles.find(file => file.path === outputPath || file.path.endsWith('/readonly-runner.cjs'));
if (!output) throw new Error('esbuild did not produce the read-only runner');
const inventory = formatInventory(packagesFromMetafile(result.metafile, root));

if (process.argv.includes('--check')) {
  const [committedOutput, committedInventory] = await Promise.all([
    readFile(outputPath, 'utf8').catch(() => ''), readFile(inventoryPath, 'utf8').catch(() => ''),
  ]);
  if (committedOutput !== output.text || committedInventory !== inventory) {
    throw new Error('read-only runner bundle or package inventory is stale; run node tools/build-readonly-runner.mjs');
  }
} else {
  await Promise.all([writeFile(outputPath, output.text), writeFile(inventoryPath, inventory)]);
}
