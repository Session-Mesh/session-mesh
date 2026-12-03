// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {execFile} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./pi_wake_retry.mjs', import.meta.url));

test('Pi retries a wake send when idle and replays a timed-out ACK', {timeout: 20_000}, async () => {
  // The shared pytest fixture changes the process clock and environment.
  await run(process.execPath, [fixture], {timeout: 15_000, killSignal: 'SIGKILL'});
});
