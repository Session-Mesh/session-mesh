// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {SessionIncarnation, SessionListingCoverage, TransportSessionListingMetadata} from "./transport-contract.ts";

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
 * Parse the optional metadata carried by a `/api/sessions` response. Undefined means a legacy
 * complete listing; null means malformed or an unsupported metadata version and must fail closed.
 */
export function parseTransportSessionListing(value: unknown): TransportSessionListingMetadata | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const metadata = value as Record<string, unknown>;
  if (metadata.version !== 1 || !metadata.coverage || typeof metadata.coverage !== "object" || Array.isArray(metadata.coverage)) return null;
  const coverage = metadata.coverage as Record<string, unknown>;
  let parsedCoverage: SessionListingCoverage;
  if (coverage.kind === "complete") parsedCoverage = {kind: "complete"};
  else if (coverage.kind === "scoped" && typeof coverage.scope === "string" && coverage.scope.length > 0) {
    parsedCoverage = {kind: "scoped", scope: coverage.scope};
  } else return null;
  let revoked: SessionIncarnation[] | undefined;
  if (metadata.revoked !== undefined) {
    if (!Array.isArray(metadata.revoked)) return null;
    revoked = [];
    const seen = new Set<string>();
    for (const value of metadata.revoked) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const session = value as Record<string, unknown>;
      if (typeof session.name !== "string" || !session.name || typeof session.created !== "number" || !Number.isFinite(session.created)) return null;
      const identity = {name: session.name, created: session.created};
      const identityKey = key(identity);
      if (seen.has(identityKey)) return null;
      seen.add(identityKey);
      revoked.push(identity);
    }
  }
  return {version: 1, coverage: parsedCoverage, ...(revoked === undefined ? {} : {revoked})};
}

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
  const revoked = [...(next.revoked ?? [])];

  for (const session of previous) {
    const identity = key(session);
    if (revokedKeys.has(identity)) continue;
    else if (sessionKeys.has(identity)) continue;
    else if (next.coverage.kind === "complete") ended.push(session);
    else leftScope.push(session);
  }

  return {visible, ended, leftScope, revoked};
}
