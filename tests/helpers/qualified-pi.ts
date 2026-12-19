// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {spawnSync} from 'node:child_process';
import path from 'node:path';

// Match the launch helper's version grammar and minimum. An explicitly selected
// executable is a test requirement; an unqualified ambient Pi is optional.
export function qualifiedPi(selected = process.env.MESH_PI_CMD): string | undefined {
  const executable = selected || 'pi';
  const found = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', executable], {encoding: 'utf8'}).stdout.trim();
  const resolved = found ? path.resolve(found) : executable;
  const probe = spawnSync(resolved, ['--version'], {encoding: 'utf8', timeout: 5000});
  const version = probe.stdout?.trim() ?? '';
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  const qualified = probe.status === 0 && match &&
    (BigInt(match[1]) > 1n || (BigInt(match[1]) === 1n && BigInt(match[2]) >= 3n));
  if (!qualified && selected) throw new Error(`MESH_PI_CMD requires Pi 1.3.0 or later: ${executable} (${version || probe.error?.message || probe.stderr})`);
  return qualified ? resolved : undefined;
}
