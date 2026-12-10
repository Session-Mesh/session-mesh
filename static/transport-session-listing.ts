// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** The stable identity of one session incarnation in a transport listing. */
export interface SessionIncarnation {
  readonly name: string;
  readonly created: number;
}

export type SessionListingCoverage =
  | { readonly kind: "complete" }
  | { readonly kind: "scoped"; readonly scope: string };

/**
 * One observed listing. `revoked` is explicit: omission from a scoped listing means the row left
 * the scope, not that it ended. A revoked incarnation is hidden even if a stale row is also present.
 */
export interface SessionListingSnapshot {
  readonly coverage: SessionListingCoverage;
  readonly sessions: readonly SessionIncarnation[];
  readonly revoked?: readonly SessionIncarnation[];
}

export interface SessionListingReconciliation {
  /** Current rows, excluding explicitly revoked incarnations. */
  readonly visible: readonly SessionIncarnation[];
  /** Previously observed incarnations absent from a complete listing. */
  readonly ended: readonly SessionIncarnation[];
  /** Previously observed incarnations absent from a scoped listing. */
  readonly leftScope: readonly SessionIncarnation[];
  /** Explicitly revoked incarnations, regardless of listing coverage. */
  readonly revoked: readonly SessionIncarnation[];
}

const key = ({name, created}: SessionIncarnation): string => JSON.stringify([name, created]);

/**
 * Classify omissions without treating a partial listing as an end-of-session signal. Identity is
 * the pair (name, created), so a new session reusing a name never inherits the prior incarnation.
 */
export function reconcileSessionListing(
  previous: readonly SessionIncarnation[],
  next: SessionListingSnapshot,
): SessionListingReconciliation {
  const revokedKeys = new Set((next.revoked ?? []).map(key));
  const sessionKeys = new Set(next.sessions.map(key));
  const visible = next.sessions.filter(session => !revokedKeys.has(key(session)));
  const ended: SessionIncarnation[] = [];
  const leftScope: SessionIncarnation[] = [];
  const revoked: SessionIncarnation[] = [];

  for (const session of previous) {
    const identity = key(session);
    if (revokedKeys.has(identity)) revoked.push(session);
    else if (sessionKeys.has(identity)) continue;
    else if (next.coverage.kind === "complete") ended.push(session);
    else leftScope.push(session);
  }

  return {visible, ended, leftScope, revoked};
}
