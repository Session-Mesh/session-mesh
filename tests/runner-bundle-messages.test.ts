// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

test('web-only edits leave the runner byte-identical while pairing edits invalidate it', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'runner-messages-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  for (const dir of ['backend/readonly-runner', 'static/i18n', 'static/vendor', 'tools/third-party'])
    mkdirSync(join(cwd, dir), {recursive: true});
  for (const file of ['tools/build.ts','tools/build-manifest.ts', 'tools/third-party/board-inventory.mjs'])
    copyFileSync(file, join(cwd, file));
  symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'dir');
  writeFileSync(join(cwd, 'backend/readonly-runner/runner.ts'), `
    import en from '../../static/i18n/en.json' with {type:'json'};
    import fr from '../../static/i18n/fr.json' with {type:'json'};
    console.log(JSON.stringify([en, fr]));
  `);
  function build(web: string, pairing: string) {
    for (const lang of ['en', 'fr'])
      writeFileSync(join(cwd, 'static/i18n', lang + '.json'),
        JSON.stringify({'ui.example': web, 'runnerPairing.example': lang + pairing}));
    execFileSync(process.execPath, ['--experimental-strip-types','tools/build.ts','--only','readonly-runner'], {cwd});
    return readFileSync(join(cwd, 'static/vendor/readonly-runner.cjs'), 'utf8');
  }
  const original = build('first', 'message');
  assert.equal(build('second', 'message'), original);
  assert.notEqual(build('second', 'updated'), original);
  const output = execFileSync(process.execPath, ['static/vendor/readonly-runner.cjs'], {cwd, encoding: 'utf8'});
  assert.deepEqual(JSON.parse(output), [{'runnerPairing.example':'enupdated'}, {'runnerPairing.example':'frupdated'}]);

  const bundle = join(cwd, 'static/vendor/readonly-runner.cjs');
  const inventory = join(cwd, 'static/vendor/readonly-runner-packages.json');
  const before = [readFileSync(bundle), readFileSync(inventory)];
  writeFileSync(join(cwd, 'tools/third-party/board-inventory.mjs'), `
    export function packagesFromMetafile() { throw new Error('invalid package metadata'); }
    export function formatInventory() { return ''; }
  `);
  assert.throws(() => build('second', 'changed'), /invalid package metadata/);
  assert.deepEqual([readFileSync(bundle), readFileSync(inventory)], before);
});
