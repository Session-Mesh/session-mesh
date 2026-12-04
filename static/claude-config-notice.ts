// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The "Claude configuration" notice: which layout reports the page acts on, and the browser-local
// dismissal. A dismissal is bound to the reported pair (state, default layout): the notice stays
// hidden while that pair is unchanged and comes back when either part changes.

export type ClaudeConfigLayout = { state: "split" | "legacy-only"; defaultLayout: "legacy" | "redirected" };
// The page's browser-local store (static/app.js `store`): values are stored as JSON.
export type PreferenceStore = { get(key: string, fallback: unknown): unknown; set(key: string, value: unknown): void };

export const DISMISSED_KEY = "claude-config-dismissed";

// The pair the server reported, or null when it is absent or not one this page knows.
export function parseLayout(raw: unknown): ClaudeConfigLayout | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { state, default_layout: defaultLayout } = raw as Record<string, unknown>;
  if ((state !== "split" && state !== "legacy-only") || (defaultLayout !== "legacy" && defaultLayout !== "redirected")) return null;
  return { state, defaultLayout };
}

export const layoutKey = (layout: ClaudeConfigLayout): string => `${layout.state}|${layout.defaultLayout}`;

export function isDismissed(store: PreferenceStore, layout: ClaudeConfigLayout): boolean {
  return store.get(DISMISSED_KEY, null) === layoutKey(layout);
}

export function dismiss(store: PreferenceStore, layout: ClaudeConfigLayout): void {
  store.set(DISMISSED_KEY, layoutKey(layout));
}

// The server no longer reports a layout: forget the dismissal so the same state shown later is not hidden.
export function clearDismissal(store: PreferenceStore): void {
  store.set(DISMISSED_KEY, null);
}

// What the page does with each report: whether the notice is hidden for the observed layout. A stored
// dismissal that is not for this layout (or a report without one) is forgotten, so a dismissal never
// survives a visit to another pair and the first pair shown again later is not hidden without a new one.
export function observe(store: PreferenceStore, layout: ClaudeConfigLayout | null): boolean {
  if (!layout || !isDismissed(store, layout)) clearDismissal(store);
  return !layout || isDismissed(store, layout);
}
