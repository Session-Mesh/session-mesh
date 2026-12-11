// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import assert from 'node:assert/strict';
import path from 'node:path';
import {removeScratch} from './mesh-server-lib.ts';

/** Fail before launching a replay whose PTY socket cannot fit in the host's pathname limit. */
export function ensureReplaySocketPath(where: {home: string; scratch: string}): void {
  const limit = process.platform === 'linux' ? 107 : 103;
  if (Buffer.byteLength(path.join(where.home, 'run', 'session-mesh', 'ptyhost.sock')) <= limit) return;
  removeScratch(where.scratch);
  assert.fail('lifecycle replay PTY socket path exceeds the platform limit');
}
