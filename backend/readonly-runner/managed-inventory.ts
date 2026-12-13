// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

export type SessionIdentity = Readonly<{name: string; created: number}>;
export const MAX_INVENTORY_ITEMS = 256;
export const MAX_INVENTORY_BYTES = 64 * 1024;
const MAX_SESSION_NAME_BYTES = 128;

export function parseSessionIdentity(value: unknown): SessionIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.name !== 'string' || row.name.length === 0 ||
      Buffer.byteLength(row.name, 'utf8') > MAX_SESSION_NAME_BYTES ||
      typeof row.created !== 'number' || !Number.isSafeInteger(row.created) || row.created <= 0) return null;
  return {name: row.name, created: row.created};
}

export function parseAllowedSessions(value: unknown): SessionIdentity[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_INVENTORY_ITEMS) throw new TypeError('managed_config_invalid');
  const sessions = value.map(parseSessionIdentity);
  if (sessions.some(session => !session) || !unique(sessions as SessionIdentity[]))
    throw new TypeError('managed_config_invalid');
  return sessions as SessionIdentity[];
}

export function parseLocalInventory(value: unknown): SessionIdentity[] {
  if (!Array.isArray(value) || value.length > MAX_INVENTORY_ITEMS) throw new TypeError('pty_inventory_reply_invalid');
  const sessions = value.map(parseSessionIdentity);
  if (sessions.some(session => !session) || !unique(sessions as SessionIdentity[]))
    throw new TypeError('pty_inventory_reply_invalid');
  return sessions as SessionIdentity[];
}

export function createInventoryEnvelope(sessions: readonly SessionIdentity[]): string {
  if (sessions.length > MAX_INVENTORY_ITEMS || !unique(sessions)) throw new TypeError('pty_inventory_reply_invalid');
  const message = JSON.stringify({v: 2, t: 'inventory', sessions});
  if (Buffer.byteLength(message, 'utf8') > MAX_INVENTORY_BYTES) throw new TypeError('pty_inventory_too_large');
  return message;
}

export function parseSelection(value: unknown, sessions: readonly SessionIdentity[]): SessionIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.v !== 2 || row.t !== 'select' || Object.keys(row).length !== 4) return null;
  const selected = parseSessionIdentity(row);
  if (!selected || !sessions.some(item => item.name === selected.name && item.created === selected.created)) return null;
  return selected;
}

function unique(sessions: readonly SessionIdentity[]): boolean {
  return new Set(sessions.map(session => JSON.stringify([session.name, session.created]))).size === sessions.length;
}
