// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {SessionListingCoverage} from './transport-contract.ts';

/** An opaque source selects a route; it is never evidence of permission to use that route. */
export type SourceSession = Readonly<{source: string; name: string; created: number}>;
export type SourceSnapshot =
  | Readonly<{version: 2; source: string; availability: 'ready'; coverage: SessionListingCoverage;
      sessions: readonly SourceSession[]; revoked: readonly SourceSession[]}>
  | Readonly<{version: 2; source: string; availability: 'unavailable'}>;

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);
const identity = (value: unknown, source: string): SourceSession | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.source !== source || typeof row.name !== 'string' || row.name.length === 0 ||
      typeof row.created !== 'number' ||
      !Number.isFinite(row.created) || row.created < 0) return null;
  return {source, name: row.name, created: row.created};
};
const key = ({source, name, created}: SourceSession): string => JSON.stringify([source, name, created]);

/** Parse one source's complete or scoped observation. A missing source must be explicit. */
export function parseSourceSnapshot(value: unknown, expectedSource: string): SourceSnapshot | null {
  if (!validId(expectedSource) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.version !== 2 || row.source !== expectedSource) return null;
  if (row.availability === 'unavailable') {
    if ('sessions' in row || 'revoked' in row || 'coverage' in row) return null;
    return {version: 2, source: expectedSource, availability: 'unavailable'};
  }
  if (row.availability !== 'ready' || !row.coverage || typeof row.coverage !== 'object' ||
      Array.isArray(row.coverage) || !Array.isArray(row.sessions)) return null;
  const coverage = row.coverage as Record<string, unknown>;
  let parsedCoverage: SessionListingCoverage;
  if (coverage.kind === 'complete' && Object.keys(coverage).length === 1) parsedCoverage = {kind: 'complete'};
  else if (coverage.kind === 'scoped' && validId(coverage.scope) && Object.keys(coverage).length === 2)
    parsedCoverage = {kind: 'scoped', scope: coverage.scope};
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
  const sessions = parseRows(row.sessions), revoked = parseRows(row.revoked === undefined ? [] : row.revoked);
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
  snapshots: readonly SourceSnapshot[]): SourceReconciliation {
  const sources = new Map<string, SourceSnapshot>();
  const verified: SourceSnapshot[] = [];
  for (const snapshot of snapshots) {
    // Revalidate at this public boundary: a structurally typed caller may bypass the parser.
    const source = snapshot && typeof snapshot === 'object' ? snapshot.source : undefined;
    const parsed = parseSourceSnapshot(snapshot, source as string);
    if (!parsed) throw new TypeError('invalid_source_snapshot');
    if (sources.has(parsed.source)) throw new TypeError('duplicate_source');
    sources.set(parsed.source, parsed);
    verified.push(parsed);
  }
  const previousKeys = new Set<string>();
  for (const session of previous) {
    if (!session || !validId(session.source) || !identity(session, session.source))
      throw new TypeError('invalid_previous_session');
    const identityKey = key(session);
    if (previousKeys.has(identityKey)) throw new TypeError('duplicate_previous_session');
    previousKeys.add(identityKey);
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
  for (const session of previous) {
    const snapshot = sources.get(session.source);
    if (!snapshot || snapshot.availability === 'unavailable') unavailable.push(session);
    else if (revokedKeys.has(key(session)) || visibleKeys.has(key(session))) continue;
    else if (snapshot.coverage.kind === 'complete') ended.push(session);
    else leftScope.push(session);
  }
  return {visible, ended, leftScope, revoked, unavailable};
}
