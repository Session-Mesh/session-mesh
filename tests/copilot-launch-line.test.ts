// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The launch line is typed into the user's interactive shell: `VAR=value command` is not valid in csh and tcsh, so
// the assignment travels through `env` (OpenCode, Gemini, Copilot and Vibe all do). Read from the native launch
// helpers (ocaml/launch_helpers).
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {launchHelper, REPO, shellWords} from './helpers/native-launch-args.ts';

test('the Copilot line starts with env, names the event helper, and keeps the options of the run after it', () => {
  const answer = launchHelper('copilot', 'copilot --resume=0cb916db-26aa-40f2-86b5-1ba81b225fd2',
    {HOME: os.tmpdir(), MESH_BIN_DIR: path.join(REPO, 'bin')});
  const words = shellWords(answer.ok as string);
  assert.deepEqual([words[0], words[1]!.split('=', 1)[0], words[2], words[3]],
    ['env', 'MESH_EVENT_BIN', 'copilot', '--resume=0cb916db-26aa-40f2-86b5-1ba81b225fd2']);
});
