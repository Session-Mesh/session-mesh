// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { build, type Plugin } from 'esbuild';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { outputs, type Output } from './build-manifest.ts';

const root = join(import.meta.dirname, '..');
const { values } = parseArgs({options: {
  only: {type: 'string'}, check: {type: 'boolean'}, list: {type: 'boolean'},
}});
const selected = outputs.filter(o => values.only === undefined || o.group === values.only);
if (!selected.length) throw new Error('Unknown build group: ' + values.only);

async function emit(entry: Output, path: string, bytes: Uint8Array) {
  const file = join(root, path);
  if (!values.check) return writeFile(file, bytes);
  if (!(await readFile(file)).equals(bytes)) {
    throw new Error(path + ' is stale; run npm run build:' + entry.group);
  }
}

async function board(entry: Output) {
  const {renderBoard, checkBoardFiles} = await import('./board-assets.mjs');
  if (!values.check) return renderBoard(root, root, entry);
  const stage = await mkdtemp(join(tmpdir(), 'board-check-'));
  try {
    await renderBoard(root, stage, entry);
    const files = await readdir(stage, {recursive: true, withFileTypes: true});
    const expected = new Set<string>();
    for (const file of files) {
      if (!file.isFile()) continue;
      const path = relative(stage, join(file.parentPath, file.name));
      expected.add(path);
      await emit(entry, path, await readFile(join(stage, path)));
    }
    await checkBoardFiles(root, expected);
  } finally {
    await rm(stage, {recursive: true, force: true});
  }
}

const runnerMessages: Plugin = {
    name: 'runner-messages',
    setup(builder) {
      builder.onLoad({filter: /[\\/]static[\\/]i18n[\\/](en|fr)\.json$/}, async ({path}) => {
        const messages = JSON.parse(await readFile(path, 'utf8'));
        const keys = Object.keys(messages).filter(key => key.startsWith('runnerPairing.')).sort();
        if (!keys.length) throw new Error('Missing runner messages');
        return {loader: 'json', contents: JSON.stringify(Object.fromEntries(keys.map(key => [key, messages[key]])))};
      });
    },
};

async function run(entry: Output) {
  if (entry.special === 'board') return board(entry);
  if (entry.special === 'optional-projects') {
    try { await access(join(root, entry.input)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
  const runner = entry.special === 'runner';
  const result = await build({
    absWorkingDir: root, entryPoints: [entry.input], outfile: entry.output,
    bundle: true, write: false, format: entry.format, platform: entry.platform,
    target: entry.target, globalName: entry.globalName, minify: !entry.unminified,
    legalComments: entry.preserveLegalComments ? undefined : 'none',
    banner: entry.banner ? {js: entry.banner} : undefined,
    footer: entry.special === "jsqr" ? {js: "/*! Bundled jsQR 1.4.0 (Apache-2.0)\n" +
      (await readFile(join(root, "node_modules/jsqr/LICENSE"), "utf8")).trim() + "\n*/"} : undefined,
    metafile: runner, plugins: runner ? [runnerMessages] : [],
  });
  const file = result.outputFiles.find(f => f.path === join(root, entry.output));
  if (!file || result.outputFiles.length !== 1) throw new Error('Unexpected outputs for ' + entry.input);
  let inventory: string | undefined;
  if (runner) {
    const {formatInventory, packagesFromMetafile} = await import('./third-party/board-inventory.mjs');
    inventory = formatInventory(packagesFromMetafile(result.metafile, root));
  }
  await emit(entry, entry.output, file.contents);
  if (inventory !== undefined) {
    await emit(entry, 'static/vendor/readonly-runner-packages.json', Buffer.from(inventory));
  }
}

for (const entry of selected) {
  if (values.list) console.log(entry.group, entry.output);
  else await run(entry);
}
