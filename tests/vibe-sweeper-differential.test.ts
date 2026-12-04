// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The purge rule of mesh-web (ocaml/web/vibe_sweeper.ml) against its oracle, agentmcp.purge_vibe_hooks with the
// list the Python sweeper builds: the same entries (claimed, old, young, links, a link inside a directory, a plain
// file) in two configuration directories, one swept by the Python function with the grace period of the server,
// the other by mesh-web at start. The two must leave the same names and leave what the links point at unchanged.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import {removeScratch, REPO, scratchHome} from './mesh-server-lib.ts';
import {buildScenario, CLAIMED, CLAIMED_LINK, names, outsideState, startNative, until} from './vibe-sweeper-lib.ts';

const LISTING = [{name: 's1', meta: {vibe_hooks: CLAIMED}}, {name: 's2', meta: {vibe_hooks: CLAIMED_LINK}}, {name: 's3', meta: {}},
  {name: 's4', meta: {vibe_hooks: null}}, 'nor an item'];

test('mesh-web leaves what agentmcp.purge_vibe_hooks leaves', {timeout: 180_000}, async () => {
  const oracle = await scratchHome('vibe-oracle-');
  const scenario = buildScenario(oracle.confDir);
  const before = outsideState(scenario.outside);
  const program = `import sys, json
sys.path.insert(0, ${JSON.stringify(REPO)})
import agentmcp
keep = {item["meta"].get("vibe_hooks") for item in json.loads(sys.argv[2])
        if isinstance(item, dict) and isinstance(item.get("meta"), dict)}
print(json.dumps(agentmcp.purge_vibe_hooks(sys.argv[1], keep, agentmcp.VIBE_HOOKS_GRACE)))`;
  const removedByPython = JSON.parse(execFileSync(process.env.MESH_PYTHON || 'python3', ['-I', '-c', program, oracle.confDir, JSON.stringify(LISTING)],
    {cwd: REPO, encoding: 'utf8', env: {PATH: process.env.PATH, HOME: oracle.home}, timeout: 60_000}).trim()) as number;
  const expected = names(scenario.root);
  assert.equal(removedByPython, 5, `the oracle removes the five old unclaimed entries (left: ${expected})`);
  assert.deepEqual(outsideState(scenario.outside), before);
  removeScratch(oracle.scratch);

  let native!: Awaited<ReturnType<typeof startNative>>;
  let swept!: ReturnType<typeof buildScenario>;
  let nativeBefore: unknown;
  native = await startNative(() => LISTING, confDir => { swept = buildScenario(confDir); nativeBefore = outsideState(swept.outside); });
  try {
    assert.ok(await until(() => names(swept.root).join() === expected.join()), `native left: ${names(swept.root)}; oracle: ${expected}\n${native.front.output()}`);
    assert.deepEqual(outsideState(swept.outside), nativeBefore);
    assert.deepEqual(path.basename(swept.root), path.basename(scenario.root));
  } finally {
    await native.stop();
    removeScratch(native.where.scratch);
  }
});
