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
export interface ProfilePolicy {
  readonly mode: 'configuration' | 'prepared' | 'receipt';
  readonly backend: string;
  readonly label: string;
}
export interface Account {
  readonly profilePolicy: ProfilePolicy | null;
  readonly managedLaunch: boolean;
}
export interface ClientPresentation {
  readonly mailbox?: Readonly<{ownerPanel: boolean}>;
  readonly name: string;
  readonly idle: IdleSupport;
  readonly newline: 'ordinary' | 'line-feed';
  readonly recovery: Recovery | null;
  readonly history?: History;
  readonly presets?: readonly string[];
  readonly account?: Account;
  readonly observation?: Readonly<{notices: readonly Readonly<{code: string; messageKey: string}>[]}>;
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
const key = (value: unknown): value is string => typeof value === 'string'
  && /^[a-zA-Z0-9._-]{1,128}$/.exec(value)?.[0] === value;
const argvText = (value: unknown): value is string => typeof value === 'string'
  && !value.includes('\0') && new TextEncoder().encode(value).length <= 4096;
const clientName = (value: unknown): value is string => typeof value === 'string'
  && /^[a-z][a-z0-9-]{0,31}$/.test(value) && !/[\r\n]/.test(value);

function parseAccount(value: unknown): Account | null {
  if (!record(value) || typeof own(value, 'managed_launch') !== 'boolean') return null;
  const raw = own(value, 'profile_policy');
  let profilePolicy: ProfilePolicy | null = null;
  if (raw !== null) {
    if (!record(raw)) return null;
    const mode = own(raw, 'mode'), backend = own(raw, 'backend'), label = own(raw, 'label');
    if ((mode !== 'configuration' && mode !== 'prepared' && mode !== 'receipt') || !clientName(backend)
        || typeof label !== 'string' || label.length === 0 || !argvText(label)) return null;
    profilePolicy = Object.freeze({mode, backend, label});
  }
  return Object.freeze({profilePolicy, managedLaunch: own(value, 'managed_launch') === true});
}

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
    const presetNames = new Set<string>();
    const noticeCodes = new Set<string>();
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
      let mailbox: ClientPresentation['mailbox'];
      if (Object.hasOwn(raw, 'mailbox')) {
        const section = own(raw, 'mailbox');
        if (!record(section) || typeof own(section, 'owner_panel') !== 'boolean') return null;
        mailbox = Object.freeze({ownerPanel: own(section, 'owner_panel') === true});
      }
      const history = Object.hasOwn(raw, 'history') ? parseHistory(own(raw, 'history')) : undefined;
      if (history === null) return null;
      let presets: readonly string[] | undefined;
      if (Object.hasOwn(raw, 'presets')) {
        const values = own(raw, 'presets');
        if (!Array.isArray(values) || values.length === 0) return null;
        const names: string[] = [];
        for (const preset of values) {
          if (!clientName(preset) || presetNames.has(preset)) return null;
          presetNames.add(preset); names.push(preset);
        }
        presets = Object.freeze(names);
      }
      const account = Object.hasOwn(raw, 'account') ? parseAccount(own(raw, 'account')) : undefined;
      if (account === null) return null;
      let observation: ClientPresentation['observation'];
      if (Object.hasOwn(raw, 'observation')) {
        const section = own(raw, 'observation');
        if (!record(section)) return null;
        const values = own(section, 'notices');
        if (!Array.isArray(values)) return null;
        const notices: {code: string; messageKey: string}[] = [];
        for (const value of values) {
          if (!record(value)) return null;
          const code = own(value, 'code'), messageKey = own(value, 'message_key');
          if (typeof code !== 'string' || /^[a-z][a-z0-9-]{0,63}$/.exec(code)?.[0] !== code
              || !key(messageKey) || noticeCodes.has(code)) return null;
          noticeCodes.add(code); notices.push(Object.freeze({code, messageKey}));
        }
        observation = Object.freeze({notices: Object.freeze(notices)});
      }
      policies.set(name, Object.freeze({name, idle, newline, recovery, ...(history ? {history} : {}),
        ...(mailbox ? {mailbox} : {}), ...(presets ? {presets} : {}), ...(account ? {account} : {}), ...(observation ? {observation} : {})}));
    }
    const values = Object.freeze([...policies.values()]);
    return Object.freeze({get: (name: unknown) => typeof name === 'string' ? policies.get(name) : undefined,
      values: () => values});
  } catch { return null; }
}

/** Compare normalized declarations by client identity, independent of snapshot object identity. */
export function sameCatalogue(left: Catalogue | null, right: Catalogue | null): boolean {
  if (left === right) return true;
  if (!left || !right || left.values().length !== right.values().length) return false;
  return left.values().every(client => {
    const other = right.get(client.name);
    return other !== undefined && JSON.stringify(client) === JSON.stringify(other);
  });
}

/** Preset aliases belong to their declaration; their identity is not a backend name. */
export function presetOwner(catalogue: Catalogue | null, preset: unknown): ClientPresentation | undefined {
  return typeof preset === 'string' ? catalogue?.values().find(client => client.presets?.includes(preset)) : undefined;
}
/** Provenance is sufficient for a label only, never for terminal operation selection. */
export function defaultAccount(catalogue: Catalogue | null, session: unknown): boolean {
  if (!record(session) || own(session, 'kind') !== 'mesh') return false;
  const agent = own(session, 'agent');
  const name = record(agent) && own(agent, 'type') || own(session, 'known_agent');
  return catalogue?.get(name)?.account?.profilePolicy?.mode === 'configuration';
}
export function aliasAvailable(catalogue: Catalogue | null, preset: unknown, alias: unknown): boolean {
  const owner = presetOwner(catalogue, preset);
  return !!owner?.account?.profilePolicy && record(alias) && own(alias, owner.name) === true;
}
export function aliasLabel(catalogue: Catalogue | null, preset: unknown, alias: unknown): string | undefined {
  if (!record(alias)) return undefined;
  const policy = presetOwner(catalogue, preset)?.account?.profilePolicy;
  const labels = own(alias, 'backend_labels');
  const label = policy && record(labels) ? own(labels, policy.backend) : undefined;
  const fallback = own(alias, 'label');
  return typeof label === 'string' ? label : typeof fallback === 'string' ? fallback : undefined;
}
/** Prepared defaults need no alias lookup; selected or remembered identities always wait for discovery. */
export function accountLoadRequired(catalogue: Catalogue | null, preset: unknown, selected: unknown, remembered: unknown): boolean {
  if (selected || remembered) return true;
  const policy = presetOwner(catalogue, preset)?.account?.profilePolicy;
  return policy !== null && policy?.mode !== 'prepared';
}
/** Return only the closed launch reference; the caller must also require membership in its current offers. */
export function managedProfile(catalogue: Catalogue | null, preset: unknown, offer: unknown):
    {backend: string; id: string; context_revision: string} | null {
  const owner = presetOwner(catalogue, preset), policy = owner?.account?.profilePolicy;
  if (!owner || preset !== owner.name || owner.account?.managedLaunch !== true || !policy || !record(offer)
      || own(offer, 'backend') !== policy.backend || own(offer, 'managed') !== true || own(offer, 'enabled') !== true) return null;
  const id = own(offer, 'id'), revision = own(offer, 'context_revision');
  return typeof id === 'string' && /^p-[a-f0-9]{16}$/.test(id) && !/[\r\n]/.test(id)
    && typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) && !/[\r\n]/.test(revision)
    && typeof own(offer, 'label') === 'string' ? {backend: policy.backend, id, context_revision: revision} : null;
}

export function policy(catalogue: Catalogue | null, session: unknown): ClientPresentation | undefined {
  if (!record(session)) return undefined;
  const agent = own(session, 'agent');
  return record(agent) ? catalogue?.get(own(agent, 'type')) : undefined;
}

/** An owned startup explanation, independent of discovered agent and input authority. */
export function noticeMessage(catalogue: Catalogue | null, code: unknown): string | null {
  if (typeof code !== 'string') return null;
  for (const client of catalogue?.values() ?? []) {
    const notice = client.observation?.notices.find(notice => notice.code === code);
    if (notice) return notice.messageKey;
  }
  return null;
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

/** Display data only. Callers keep the exact runner, session and creation time for selection. */
export interface SessionDisplay {
  readonly name: string;
  readonly label?: string;
  readonly agent?: string;
  readonly directory?: string;
  readonly folder?: string;
  readonly project?: string;
}

export function sessionTitle(row: SessionDisplay): string {
  return row.label || row.name;
}

export function sessionLocation(row: SessionDisplay): string {
  return [row.name, row.directory].filter(Boolean).join(' · ');
}

export function sessionSearch(row: SessionDisplay, extra: readonly string[] = []): string {
  return [row.label, row.name, row.agent, row.directory, row.folder, row.project, ...extra]
    .filter(Boolean).join(' ').toLowerCase();
}
