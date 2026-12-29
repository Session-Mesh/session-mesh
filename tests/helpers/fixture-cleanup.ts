// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {type ChildProcess} from 'node:child_process';

/** Observe from spawn time: exitCode alone does not mean the child's streams have closed. */
export function childClosed(child: ChildProcess): Promise<void> {
  return new Promise(resolve => child.once('close', () => resolve()));
}

/** A held operation must reach its fixture gate before it can finish. */
export async function waitForFixtureGate(started: Promise<void>, operation: Promise<unknown>, label: string,
                                        signal: AbortSignal): Promise<void> {
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, {once: true});
  });
  try {
    await Promise.race([
      cancelled,
      started,
      operation.then(() => { throw new Error(`${label} completed before reaching the fixture gate`); }),
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Attempt every cleanup in order, preserving the body error and each cleanup error. */
export async function withFixtureCleanup(body: () => Promise<void>, cleanup: () => (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  try { await body(); } catch (error) { errors.push(error); }
  try {
    for (const step of cleanup()) {
      try { await step(); } catch (error) { errors.push(error); }
    }
  } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Fixture body and cleanup failures');
}
