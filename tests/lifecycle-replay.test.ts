// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Replay the session lifecycle model's recorded scenario against the native web front on a real
// PTY host. After each step the observed view must equal the model's view. Needs MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import test from 'node:test';
import {canonical, itf, ReplaySide, scenario} from './lifecycle-replay-lib.ts';

async function replay(): Promise<string[]> {
  const side = new ReplaySide();
  const differences: string[] = [];
  try {
    await side.start();
    for (const [index, step] of scenario().entries()) {
      await side.step(step.action, step.picks);
      const observed = canonical(itf(await side.view()));
      if (process.env.REPLAY_DEBUG) console.log(index, step.action, observed);
      if (observed !== canonical(step.view))
        differences.push(`step ${index} ${step.action}:\n  model ${canonical(step.view)}\n  native ${observed}`);
    }
    assert.doesNotMatch(side.output(), /handler failed|native route:|Traceback/, 'a failure was logged');
  } finally {
    if (process.env.REPLAY_DEBUG) console.log(side.output());
    await side.stop();
  }
  return differences;
}

test('the native web front replays the lifecycle model scenario', {timeout: 600_000}, async () => {
  assert.deepEqual(await replay(), []);
});
