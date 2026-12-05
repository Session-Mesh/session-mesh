// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The sweeper of Vibe's per-launch hooks directories, run by mesh-web itself (ocaml/web/vibe_sweeper.ml), with no
// server.py: the start-up round deletes what no session of the PTY host claims and is old enough, never follows a
// link, and deletes nothing while the host does not give a usable list. tests/vibe-sweeper.test.ts keeps the Python
// server's sweeper; tests/vibe-sweeper-differential.test.ts compares the two.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {removeScratch} from './mesh-server-lib.ts';
import {sleep} from './web-front-lib.ts';
import {buildScenario, CLAIMED, CLAIMED_LINK, names, outsideState, startNative, until} from './vibe-sweeper-lib.ts';

const KEPT = [CLAIMED, CLAIMED_LINK, 'vibe-unclaimed-young'].sort();

test('mesh-web sweeps the unclaimed old hooks directories at start, and nothing else', {timeout: 120_000}, async () => {
  let scenario!: ReturnType<typeof buildScenario>;
  let before: unknown;
  const native = await startNative(
    () => [{name: 's1', meta: {vibe_hooks: CLAIMED}}, {name: 's2', meta: {vibe_hooks: CLAIMED_LINK}}, {name: 's3', meta: {}},
      {name: 's4', meta: 'not a dict'}, 'nor an item'],
    confDir => { scenario = buildScenario(confDir); before = outsideState(scenario.outside); });
  try {
    assert.ok(await until(() => names(scenario.root).join() === KEPT.join()), `left: ${names(scenario.root)}\n${native.front.output()}`);
    // the links were removed, never entered: what they pointed at is as it was
    assert.deepEqual(outsideState(scenario.outside), before);
    assert.equal(fs.existsSync(path.join(scenario.outside, 'keep', 'file')), true);
    assert.equal(fs.readFileSync(path.join(scenario.root, CLAIMED, '.vibe', 'hooks.toml'), 'utf8'), 'x');
  } finally {
    await native.stop();
    removeScratch(native.where.scratch);
  }
});

for (const [label, listing] of [
  ['a refusal', {error: 'invalid request'}],
  ['a reply that is not a list', {ok: true}],
  ['a claim that is an array', [{name: 'x', meta: {vibe_hooks: ['vibe-unclaimed-old']}}]],
] as const)
test(`nothing is deleted when the PTY host answers ${label}`, {timeout: 120_000}, async () => {
  let scenario!: ReturnType<typeof buildScenario>;
  let all: string[] = [];
  const native = await startNative(() => listing, confDir => { scenario = buildScenario(confDir); all = names(scenario.root); });
  try {
    assert.ok(await until(() => native.lists() >= 1), 'the sweeper asked the host for its list');
    await sleep(750);
    assert.deepEqual(names(scenario.root), all);
  } finally {
    await native.stop();
    removeScratch(native.where.scratch);
  }
});

test('a root that is a link is refused, and what it points at is kept', {timeout: 120_000}, async () => {
  let target = '';
  const native = await startNative(() => [], confDir => {
    target = path.join(confDir, 'elsewhere');
    fs.mkdirSync(path.join(target, 'vibe-old'), {recursive: true});
    const then = Date.now() / 1000 - 86400;
    fs.utimesSync(path.join(target, 'vibe-old'), then, then);
    fs.symlinkSync(target, path.join(confDir, 'mesh-vibe-hooks'));
  });
  try {
    assert.ok(await until(() => native.lists() >= 1));
    await sleep(750);
    assert.deepEqual(fs.readdirSync(target), ['vibe-old']);
  } finally {
    await native.stop();
    removeScratch(native.where.scratch);
  }
});

test('mesh-web starts and the sweep is harmless without a mesh-vibe-hooks directory nor a PTY host list', {timeout: 120_000}, async () => {
  const native = await startNative(() => [], () => undefined);
  try {
    assert.ok(await until(() => native.lists() >= 1));
    assert.doesNotMatch(native.front.output(), /vibe hooks sweep/);
  } finally {
    await native.stop();
    removeScratch(native.where.scratch);
  }
});
