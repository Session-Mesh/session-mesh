// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { isTrackerReference } from "./terminal-references.ts";

export type SessionTarget = { name: string; created: number };
export type SessionRow = { name: string; created: number | null };
export type SessionReference = { index: number; text: string; name: string; explicit: boolean; wordIndex: number; wordLength: number };

const NAME = /^[A-Za-z0-9_-]{1,48}$/;
export function sessionName(text: string): { name: string; explicit: boolean } | null {
  const explicit = text.startsWith("mesh://");
  const name = explicit ? text.slice("mesh://".length) : text;
  // Bare tracker-shaped tokens retain their existing Projects meaning, even
  // before the tracker cache is populated. A URI can still name such a session.
  return NAME.test(name) && (explicit || !isTrackerReference(name)) ? { name, explicit } : null;
}

/** Whole, case-sensitive words, with sentence punctuation but not URL or path substrings. */
export function* sessionReferences(text: string): Generator<SessionReference> {
  for (const word of text.matchAll(/\S+/g)) {
    const value = word[0];
    const lead = value.match(/^[([{<"'\x60*]+/)?.[0].length ?? 0;
    const tail = value.match(/[)\]}>"'\x60*.,;:!?]+$/)?.[0].length ?? 0;
    const candidate = value.slice(lead, value.length - tail);
    const parsed = sessionName(candidate);
    if (parsed) yield { ...parsed, text: candidate, index: word.index + lead, wordIndex: word.index, wordLength: value.length };
  }
}
export function resolveSessionReference(name: string, rows: readonly SessionRow[]): SessionTarget | null {
  const matches = rows.filter(row => row.name === name);
  const match = matches.length === 1 ? matches[0] : undefined;
  return match && typeof match.created === "number" && Number.isFinite(match.created) && match.created > 0
    ? { name: match.name, created: match.created } : null;
}
