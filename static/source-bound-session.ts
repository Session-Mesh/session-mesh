// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {SessionListingCoverage} from './transport-contract.ts';

/** An opaque source selects a route; it is never evidence of permission to use that route. */
export type SourceSession = Readonly<{source: string; name: string; created: number}>;
export type SourceSnapshot =
  | Readonly<{version: 2; source: string; availability: 'ready'; coverage: SessionListingCoverage;
      sessions: readonly SourceSession[]; revoked: readonly SourceSession[]}>
  | Readonly<{version: 2; source: string; availability: 'unavailable'}>;
/** expectedSource comes from the trusted runner catalogue, never the received snapshot. */
export type SourceObservation = Readonly<{expectedSource: string; snapshot: unknown}>;

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);
const identity = (value: unknown, source: string): SourceSession | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const name = row.name, created = row.created;
  if (row.source !== source || typeof name !== 'string' || name.length === 0 ||
      typeof created !== 'number' || !Number.isFinite(created) || created < 0) return null;
  return {source, name, created};
};
const key = ({source, name, created}: SourceSession): string => JSON.stringify([source, name, created]);

/** Parse one source's complete or scoped observation. A missing source must be explicit. */
export function parseSourceSnapshot(value: unknown, expectedSource: string): SourceSnapshot | null {
  if (!validId(expectedSource) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.version !== 2 || row.source !== expectedSource) return null;
  const availability = row.availability;
  if (availability === 'unavailable') {
    if ('sessions' in row || 'revoked' in row || 'coverage' in row) return null;
    return {version: 2, source: expectedSource, availability: 'unavailable'};
  }
  const rawCoverage = row.coverage, rawSessions = row.sessions, rawRevoked = row.revoked;
  if (availability !== 'ready' || !rawCoverage || typeof rawCoverage !== 'object' ||
      Array.isArray(rawCoverage) || !Array.isArray(rawSessions)) return null;
  const coverage = rawCoverage as Record<string, unknown>;
  const kind = coverage.kind, scope = coverage.scope;
  let parsedCoverage: SessionListingCoverage;
  if (kind === 'complete' && Object.keys(coverage).length === 1) parsedCoverage = {kind: 'complete'};
  else if (kind === 'scoped' && validId(scope) && Object.keys(coverage).length === 2)
    parsedCoverage = {kind: 'scoped', scope};
  else return null;
  const parseRows = (raw: unknown): SourceSession[] | null => {
    if (!Array.isArray(raw)) return null;
    const seen = new Set<string>();
    const rows: SourceSession[] = [];
    for (const item of raw) {
      const session = identity(item, expectedSource);
      if (!session || seen.has(key(session))) return null;
      seen.add(key(session)); rows.push(session);
    }
    return rows;
  };
  const sessions = parseRows(rawSessions), revoked = parseRows(rawRevoked === undefined ? [] : rawRevoked);
  if (!sessions || !revoked) return null;
  return {version: 2, source: expectedSource, availability: 'ready', coverage: parsedCoverage,
    sessions, revoked};
}

export type SourceReconciliation = Readonly<{
  visible: readonly SourceSession[];
  ended: readonly SourceSession[];
  leftScope: readonly SourceSession[];
  revoked: readonly SourceSession[];
  unavailable: readonly SourceSession[];
}>;

/** One source's outage cannot end, revoke, or replace another source's incarnation. */
export function reconcileSourceSnapshots(previous: readonly SourceSession[],
  observations: readonly SourceObservation[]): SourceReconciliation {
  const sources = new Map<string, SourceSnapshot>();
  const verified: SourceSnapshot[] = [];
  for (const {expectedSource, snapshot} of observations) {
    // Revalidate against a separately supplied trusted source at this public boundary.
    const parsed = parseSourceSnapshot(snapshot, expectedSource);
    if (!parsed) throw new TypeError('invalid_source_snapshot');
    if (sources.has(parsed.source)) throw new TypeError('duplicate_source');
    sources.set(parsed.source, parsed);
    verified.push(parsed);
  }
  const previousKeys = new Set<string>(), previousVerified: SourceSession[] = [];
  for (const session of previous) {
    const source = session?.source;
    const parsed = validId(source) ? identity(session, source) : null;
    if (!parsed)
      throw new TypeError('invalid_previous_session');
    const identityKey = key(parsed);
    if (previousKeys.has(identityKey)) throw new TypeError('duplicate_previous_session');
    previousKeys.add(identityKey);
    previousVerified.push(parsed);
  }
  const visible: SourceSession[] = [], ended: SourceSession[] = [], leftScope: SourceSession[] = [],
    revoked: SourceSession[] = [], unavailable: SourceSession[] = [];
  for (const snapshot of verified) {
    if (snapshot.availability !== 'ready') continue;
    const revokedKeys = new Set(snapshot.revoked.map(key));
    for (const session of snapshot.sessions) if (!revokedKeys.has(key(session))) visible.push(session);
    for (const session of snapshot.revoked) revoked.push(session);
  }
  const visibleKeys = new Set(visible.map(key)), revokedKeys = new Set(revoked.map(key));
  for (const session of previousVerified) {
    const snapshot = sources.get(session.source);
    if (!snapshot || snapshot.availability === 'unavailable') unavailable.push(session);
    else if (revokedKeys.has(key(session)) || visibleKeys.has(key(session))) continue;
    else if (snapshot.coverage.kind === 'complete') ended.push(session);
    else leftScope.push(session);
  }
  return {visible, ended, leftScope, revoked, unavailable};
}
