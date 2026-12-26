// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {ChildProcess} from 'node:child_process';
import {removeScratch, stopServer} from '../mesh-server-lib.ts';

type Resources = {scratch: string; host?: ChildProcess; front?: {stop(): Promise<void>}};

/** Register each resource before the next readiness check can fail. */
export async function duringLabStartup<T>(scratch: string, start: (resources: Resources) => Promise<T>): Promise<T> {
  const resources: Resources = {scratch};
  try {
    return await start(resources);
  } catch (error) {
    try { await stopLab(resources); } catch { /* Preserve the original startup failure. */ }
    throw error;
  }
}

export async function stopLab(lab: Resources | undefined): Promise<void> {
  if (!lab) return;
  try {
    await lab.front?.stop();
  } finally {
    if (lab.host?.pid !== undefined) await stopServer(lab.host);
  }
  // A rejected stop leaves a possible writer. Keep its scratch directory intact.
  removeScratch(lab.scratch);
}
