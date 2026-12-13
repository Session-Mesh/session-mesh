// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {reconcileSourceSnapshots} from './source-bound-session.ts';
import type {SourceObservation, SourceSession} from './source-bound-session.ts';

/** A stable UI identity; a session name and creation time alone are not unique across runners. */
export type MultiRunnerRow = SourceSession & Readonly<{id: string}>;

export type MultiRunnerListing = Readonly<{
  /** All currently visible sessions, regardless of the presentation filter. */
  visible: readonly MultiRunnerRow[];
  /** Visible sessions from the selected runner, or all runners when selection is null. */
  shown: readonly MultiRunnerRow[];
  ended: readonly MultiRunnerRow[];
  leftScope: readonly MultiRunnerRow[];
  revoked: readonly MultiRunnerRow[];
  unavailable: readonly MultiRunnerRow[];
}>;

const row = (session: SourceSession): MultiRunnerRow => ({...session,
  id: JSON.stringify([session.source, session.name, session.created])});

/** A display key for one exact discovered registration; never an authorization token. */
export const runnerRegistrationKey = (runner: Readonly<{registrationId: string; runnerId: string}>): string =>
  JSON.stringify([runner.registrationId, runner.runnerId]);

/**
 * Prepare verified per-runner observations for a future combined view. Filtering affects only
 * presentation: it never changes the reconciliation of sessions or another runner's status.
 * The source in each observation must come from the trusted runner catalogue.
 */
export function reconcileMultiRunnerListing(
  previous: readonly SourceSession[],
  observations: readonly SourceObservation[],
  selectedSource: string | null = null,
): MultiRunnerListing {
  const result = reconcileSourceSnapshots(previous, observations);
  const visible = result.visible.map(row);
  return {
    visible,
    shown: selectedSource === null ? visible : visible.filter(session => session.source === selectedSource),
    ended: result.ended.map(row),
    leftScope: result.leftScope.map(row),
    revoked: result.revoked.map(row),
    unavailable: result.unavailable.map(row),
  };
}
