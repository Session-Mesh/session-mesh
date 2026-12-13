// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

export type ListingNormal = {status: number; headers: [string, string][]; skeleton: string; value: unknown};

type SessionRow = Record<string, unknown> & {name: string; created: number};
const TARGETS = new Map([['acct1', 1700000005], ['shell1', 1700000000.5]]);
type Variant = {source: string; lifecycle: string; time_basis: string};
const TUPLE_FIELDS = ['source', 'agent_type', 'lifecycle', 'time_basis'] as const;
const VARIANTS: Variant[] = [
  {source: 'observed-stop', lifecycle: 'stopped-observed', time_basis: 'observed_stopped_at'},
  {source: 'restart-recovery', lifecycle: 'lost-recovery', time_basis: 'lost_at'},
];

function sessions(value: unknown): SessionRow[] | undefined {
  const rows = (value as {management?: {sessions?: unknown}} | null)?.management?.sessions;
  return Array.isArray(rows) && rows.every(row => row && typeof row === 'object' && !Array.isArray(row))
    ? rows as SessionRow[] : undefined;
}
function validRows(value: unknown): SessionRow[] | undefined {
  const rows = sessions(value);
  if (!rows) return undefined;
  for (const [name, created] of TARGETS) {
    const matching = rows.filter(row => row.name === name);
    if (matching.length !== 1) return undefined;
    const row = matching[0]!;
    if (row.created !== created || typeof row.source !== 'string' || typeof row.lifecycle !== 'string' ||
        typeof row.time_basis !== 'string') return undefined;
    const variant = VARIANTS.find(item => item.source === row.source && item.lifecycle === row.lifecycle && item.time_basis === row.time_basis);
    if (!variant || row.agent_type !== (name === 'acct1' && variant.source === 'observed-stop' ? 'claude' : 'unknown')) return undefined;
  }
  const rowsByName = [...TARGETS.keys()].map(name => rows.find(row => row.name === name)!);
  if (new Set(rowsByName.map(row => `${row.source}\0${row.lifecycle}\0${row.time_basis}`)).size !== 1) return undefined;
  return rows;
}

function objectSpansInSessions(text: string): Map<string, [number, number]> | undefined {
  const marker = '"sessions": [';
  const management = text.indexOf('"management": {');
  const at = management < 0 ? -1 : text.indexOf(marker, management);
  if (at < 0) return undefined;
  const open = at + marker.length - 1;
  let depth = 0, quoted = false, escaped = false, close = -1;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue; }
    if (c === '"') quoted = true;
    else if (c === '[') depth += 1;
    else if (c === ']' && --depth === 0) { close = i; break; }
  }
  if (close < 0) return undefined;
  const spans: [number, number][] = [];
  let start = -1, braces = 0, brackets = 0;
  quoted = false; escaped = false;
  for (let i = open + 1; i < close; i += 1) {
    const c = text[i]!;
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue; }
    if (c === '"') quoted = true;
    else if (c === '{') { if (braces === 0 && brackets === 0) start = i; braces += 1; }
    else if (c === '}') { braces -= 1; if (braces === 0 && brackets === 0 && start >= 0) { spans.push([start, i + 1]); start = -1; } }
    else if (c === '[') brackets += 1;
    else if (c === ']') brackets -= 1;
  }
  const out = new Map<string, [number, number]>();
  for (const span of spans) {
    const match = /"name":\s*"(acct1|shell1)"/.exec(text.slice(span[0], span[1]));
    if (match) { if (out.has(match[1]!)) return undefined; out.set(match[1]!, span); }
  }
  return out.size === TARGETS.size ? out : undefined;
}

/** Return the opposite recorded lifecycle variant for the first post-restart answer only. */
export function listingParityAlternative(primary: ListingNormal, opposite: ListingNormal, answerIndex: number): ListingNormal | undefined {
  if (answerIndex !== 0 || primary.status !== opposite.status || JSON.stringify(primary.headers) !== JSON.stringify(opposite.headers)) return undefined;
  const primaryRows = validRows(primary.value), oppositeRows = validRows(opposite.value);
  const primarySpans = primary.skeleton === '<not compared>' ? undefined : objectSpansInSessions(primary.skeleton);
  if (!primaryRows || !oppositeRows || (primary.skeleton !== '<not compared>' && !primarySpans)) return undefined;
  const primarySessions = sessions(primary.value)!, oppositeSessions = sessions(opposite.value)!;
  const value = structuredClone(primary.value) as {management: {sessions: SessionRow[]}};
  for (const name of TARGETS.keys()) {
    const index = primarySessions.findIndex(row => row.name === name);
    const other = oppositeSessions.find(row => row.name === name)!;
    const target = value.management.sessions[index]!;
    for (const key of TUPLE_FIELDS) target[key] = other[key];
  }
  let skeleton = primary.skeleton;
  if (primarySpans) {
    const replacements = [...TARGETS.keys()].map(name => {
      const [start, end] = primarySpans.get(name)!;
      let text = skeleton.slice(start, end);
      const other = oppositeSessions.find(row => row.name === name)!;
      for (const key of TUPLE_FIELDS) {
        text = text.replace(new RegExp(`("${key}": )"[^"]*"`), `$1${JSON.stringify(other[key])}`);
      }
      return {start, end, text};
    }).sort((a, b) => b.start - a.start);
    for (const item of replacements) skeleton = skeleton.slice(0, item.start) + item.text + skeleton.slice(item.end);
  }
  return {...primary, value, skeleton};
}
