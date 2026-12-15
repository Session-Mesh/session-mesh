// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** Presentation and operation selection only; callers retain their input authority. */
export type IdleSupport = 'observable' | 'unreliable' | 'unavailable';
export interface RecoveryText {
  readonly menu: string; readonly mobile: string; readonly replaced: string; readonly restored: string;
}
export interface Recovery {
  readonly operation: 'raw-scrollback-on' | 'fullscreen-mouse';
  readonly text: RecoveryText;
}
export type HistorySupport = 'supported' | 'unavailable' | 'unknown';
export type ManualResumeWord = Readonly<{literal: string} | {conversation: true} | {conversation_prefix: string}>;
export interface History {
  readonly support: HistorySupport;
  readonly manualResume: readonly ManualResumeWord[] | null;
}
export interface ClientPresentation {
  readonly name: string;
  readonly idle: IdleSupport;
  readonly newline: 'ordinary' | 'line-feed';
  readonly recovery: Recovery | null;
  readonly history?: History;
}
export interface Catalogue {
  get(name: unknown): ClientPresentation | undefined;
  values(): readonly ClientPresentation[];
}

/** Saved-address syntax only. The server still decides whether history operations are available. */
export function historyAddress(value: unknown): {agent: string; id: string} | null {
  if (typeof value !== 'string') return null;
  const match = /^h:([a-z][a-z0-9-]{0,31}):([A-Za-z0-9][A-Za-z0-9_-]{7,63})$/.exec(value);
  return match && match[0] === value && match[1] && match[2] ? {agent: match[1], id: match[2]} : null;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;
const key = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);
const argvText = (value: unknown): value is string => typeof value === 'string'
  && !value.includes('\0') && new TextEncoder().encode(value).length <= 4096;

function parseHistory(value: unknown): History | null {
  if (!record(value)) return null;
  const support = own(value, 'support'), template = own(value, 'manual_resume');
  if (support !== 'supported' && support !== 'unavailable' && support !== 'unknown') return null;
  if (template === null) return Object.freeze({support, manualResume: null});
  if (!Array.isArray(template) || template.length === 0 || template.length > 64) return null;
  const words: ManualResumeWord[] = [];
  let placeholders = 0;
  for (const raw of template) {
    if (!record(raw) || Object.keys(raw).length !== 1) return null;
    const literal = own(raw, 'literal'), conversation = own(raw, 'conversation'), prefix = own(raw, 'conversation_prefix');
    if (argvText(literal)) words.push(Object.freeze({literal}));
    else if (conversation === true) { words.push(Object.freeze({conversation: true})); placeholders++; }
    else if (argvText(prefix) && prefix.length > 0) { words.push(Object.freeze({conversation_prefix: prefix})); placeholders++; }
    else return null;
  }
  const first = words[0];
  if (!first || !('literal' in first) || first.literal.length === 0 || placeholders !== 1) return null;
  return Object.freeze({support, manualResume: Object.freeze(words)});
}

/** Snapshot the entire v1 catalogue, or disable it. Never retain a previous catalogue. */
export function parse(value: unknown): Catalogue | null {
  try {
    if (!record(value) || own(value, 'version') !== 1) return null;
    const clients = own(value, 'clients');
    if (!Array.isArray(clients)) return null;
    const policies = new Map<string, ClientPresentation>();
    for (const raw of clients) {
      if (!record(raw)) return null;
      const name = own(raw, 'name'), activity = own(raw, 'activity'), terminal = own(raw, 'terminal');
      if (typeof name !== 'string' || !historyAddress(`h:${name}:12345678`) || policies.has(name)
          || !record(activity) || !record(terminal)) return null;
      const idle = own(activity, 'idle_support'), newline = own(terminal, 'newline');
      if ((idle !== 'observable' && idle !== 'unreliable' && idle !== 'unavailable')
          || (newline !== 'ordinary' && newline !== 'line-feed')) return null;
      const rawRecovery = own(terminal, 'scroll_recovery');
      let recovery: Recovery | null = null;
      if (rawRecovery !== null) {
        if (!record(rawRecovery)) return null;
        const operation = own(rawRecovery, 'operation'), text = own(rawRecovery, 'text');
        if ((operation !== 'raw-scrollback-on' && operation !== 'fullscreen-mouse') || !record(text)) return null;
        const menu = own(text, 'menu'), mobile = own(text, 'mobile'), replaced = own(text, 'replaced'), restored = own(text, 'restored');
        if (!key(menu) || !key(mobile) || !key(replaced) || !key(restored)) return null;
        recovery = Object.freeze({operation, text: Object.freeze({menu, mobile, replaced, restored})});
      }
      const history = Object.hasOwn(raw, 'history') ? parseHistory(own(raw, 'history')) : undefined;
      if (history === null) return null;
      policies.set(name, Object.freeze({name, idle, newline, recovery, ...(history ? {history} : {})}));
    }
    const values = Object.freeze([...policies.values()]);
    return Object.freeze({get: (name: unknown) => typeof name === 'string' ? policies.get(name) : undefined,
      values: () => values});
  } catch { return null; }
}

export function policy(catalogue: Catalogue | null, session: unknown): ClientPresentation | undefined {
  if (!record(session)) return undefined;
  const agent = own(session, 'agent');
  return record(agent) ? catalogue?.get(own(agent, 'type')) : undefined;
}
/** Matches the former newline selector: type only, with ordinary ESC CR fallback. */
export function newline(catalogue: Catalogue | null, session: unknown): string {
  return policy(catalogue, session)?.newline === 'line-feed' ? '\n' : '\x1b\r';
}
/** The existing specialized recovery condition; this does not replace caller guards. */
export function recovery(catalogue: Catalogue | null, session: unknown): Recovery | null {
  if (!record(session) || own(session, 'kind') !== 'mesh') return null;
  const agent = own(session, 'agent');
  return record(agent) && own(agent, 'foreground') === true ? policy(catalogue, session)?.recovery ?? null : null;
}
export function idleObservable(catalogue: Catalogue | null, name: unknown): boolean {
  return catalogue?.get(name)?.idle === 'observable';
}

export function historySupported(catalogue: Catalogue | null, name: unknown): boolean {
  return catalogue?.get(name)?.history?.support === 'supported';
}

/** Preserve saved client choices while separating them from the exec/live options. */
export function historyFilterEnabled(choices: unknown, name: unknown): boolean {
  if (typeof name !== 'string' || !historyAddress(`h:${name}:12345678`)) return false;
  if (!record(choices)) return true;
  const key = `agent:${name}`;
  if (Object.hasOwn(choices, key)) return Boolean(own(choices, key));
  return name !== 'exec' && name !== 'live' && Object.hasOwn(choices, name) ? Boolean(own(choices, name)) : true;
}

/** Display argv only: callers quote words, and never execute this template. */
export function manualResume(catalogue: Catalogue | null, name: unknown, id: unknown): string[] | null {
  if (typeof name !== 'string' || typeof id !== 'string' || !historyAddress(`h:${name}:${id}`)
      || !historySupported(catalogue, name)) return null;
  const template = catalogue?.get(name)?.history?.manualResume;
  return template ? template.map(word => 'literal' in word ? word.literal
    : 'conversation' in word ? id : word.conversation_prefix + id) : null;
}
