// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The replayed scenario of the session lifecycle model (specs/lifecycle/traces/replay-scenario.itf.json, see
// specs/lifecycle/README.md, "Request-level replay") against server.py and against the OCaml front with no
// server.py behind it (front_all_web.exe), each on its own home and real native PTY host. After every step each
// side's view must equal the model's, and the two sides must equal each other. Needs MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import test from 'node:test';
import {canonical, itf, ReplaySide, scenario, type SideKind} from './lifecycle-replay-lib.ts';

async function replay(kind: SideKind): Promise<{views: string[]; differences: string[]}> {
  const side = new ReplaySide(kind);
  const views: string[] = [];
  const differences: string[] = [];
  try {
    await side.start();
    for (const [index, step] of scenario().entries()) {
      await side.step(step.action, step.picks);
      const observed = canonical(itf(await side.view()));
      views.push(observed);
      if (process.env.REPLAY_DEBUG) console.log(kind, index, step.action, observed);
      if (observed !== canonical(step.view))
        differences.push(`${kind} step ${index} ${step.action}:\n  model ${canonical(step.view)}\n  ${kind} ${observed}`);
    }
    assert.doesNotMatch(side.output(), /handler failed|native route:|Traceback/, `${kind}: a failure was logged`);
  } finally {
    if (process.env.REPLAY_DEBUG) console.log(side.output());
    await side.stop();
  }
  return {views, differences};
}

test('server.py and the OCaml front replay the lifecycle model scenario', {timeout: 600_000}, async () => {
  const python = await replay('python');
  const front = await replay('front');
  const between = python.views.flatMap((view, index) => view === front.views[index] ? []
    : [`step ${index}:\n  python ${view}\n  front  ${front.views[index]}`]);
  assert.deepEqual({python: python.differences, front: front.differences, between}, {python: [], front: [], between: []});
});
