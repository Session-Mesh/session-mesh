// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { PROJECT_MEMBERSHIP_FEATURE, projectReadRequest, requestProject } from './project-host.ts';
import type { HostReply, ProjectHTTP, ProjectMembership, ProjectSummary } from './project-host.ts';
import type { ProjectSession } from './project-catalog.ts';
import { sizeTakeoverMode } from './size-takeover.ts';
import type { SizeTakeoverMode } from './size-takeover.ts';
import { createWorkApi } from './work-api.ts';
import { entryTree } from './work-derive.ts';
import { buildTree } from './work-tree.ts';
import type { TreeNode } from './work-tree.ts';
import type { RecordedSessions } from './work-project-sessions.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;
type Choice = { id: string; label: string; title?: string };
type SessionIdentity = Pick<ProjectSession, 'name' | 'created'>;
type SessionChoice = SessionIdentity & { label: string; agent?: string; conversation?: string };
type WorkScope = { kind: 'product' | 'project'; id: string };
type SessionOverride = { session: SessionIdentity; linked: boolean };
type State = 'loading' | 'ready' | 'partial' | 'unavailable';
type Options = {
  root: HTMLElement;
  request: ProjectHTTP;
  translate: Translate;
  selection: { read(): string | null; write(id: string | null): void };
  initial?: Promise<unknown>;
  readOnly?: boolean;
  notice?(message: string): void;
  sessions(): SessionChoice[];
  themes(): Choice[];
  onChange(workspace: SessionWorkspace | null, state: State, selected: string | null): void;
};
type WorkspacePreferences = {
  id: string;
  title: string;
  account: string;
  theme: string;
  sizeTakeover: SizeTakeoverMode;
  logo: string;
};
type NativeWorkspace = WorkspacePreferences & { projectId: string; machineId: string; work?: never };
type WorkWorkspace = WorkspacePreferences & { work: WorkScope; overrides: SessionOverride[]; projectId?: never; machineId?: never };
export type SessionWorkspace = NativeWorkspace | WorkWorkspace;
type Snapshot = {revision: number; profiles: SessionWorkspace[]};
type ProjectRegistry = {
  capability: HostReply;
  machineId: string;
  projects: ProjectSummary[];
};
type Membership = { projectId: string; machineId: string; boot: string; revision: string; value: ProjectMembership };
type Change = { session: ProjectSession; linked: boolean };

const maxProfiles = 20;
const maxOverrides = 2000;
const refreshInterval = 60_000;
const maxLogoBytes = 96 * 1024;
const imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const object = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function isIdentity(value: unknown): value is SessionIdentity {
  const identity = object(value);
  return !!identity && typeof identity.name === 'string' && identity.name.length > 0 && identity.name.length <= 240
    && typeof identity.created === 'number' && Number.isFinite(identity.created) && identity.created >= 0
    && (!Number.isInteger(identity.created) || Number.isSafeInteger(identity.created));
}
function identityOf({name, created}: SessionIdentity): SessionIdentity { return {name, created}; }
function identityKey({name, created}: SessionIdentity): string { return JSON.stringify([name, created]); }
function sameIdentity(a: SessionIdentity, b: SessionIdentity): boolean {
  return a.name === b.name && a.created === b.created;
}
function validLogo(value: string): boolean {
  return value === '' || value.length <= Math.ceil(maxLogoBytes / 3) * 4 + 30
    && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}
/** The app's CSP allows local raster blobs. Keep the saved data URI only in the profile. */
export function workspaceLogoUrl(value: string): string | null {
  if (!value || !validLogo(value)) return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(value);
  if (!match) return null;
  try {
    const binary = atob(match[2]!);
    if (binary.length > maxLogoBytes) return null;
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return URL.createObjectURL(new Blob([bytes], {type: match[1]!}));
  } catch { return null; }
}

function workScope(value: unknown): WorkScope | null {
  const scope = object(value);
  if (!scope || typeof scope.id !== 'string' || scope.id.length > 100) return null;
  if (scope.kind === 'product' && /^[A-Za-z0-9._-]+$/.test(scope.id)) return {kind: 'product', id: scope.id};
  if (scope.kind === 'project' && /^P-[a-fA-F0-9]{2,32}$/.test(scope.id)) return {kind: 'project', id: scope.id};
  return null;
}

export function workspaceScopeKey(workspace: SessionWorkspace): string {
  return workspace.work ? `${workspace.work.kind}:${workspace.work.id}` : `native:${workspace.machineId}:${workspace.projectId}`;
}

function profile(value: unknown): SessionWorkspace | null {
  const entry = object(value);
  if (!entry || typeof entry.id !== 'string' || !idPattern.test(entry.id)
      || typeof entry.title !== 'string' || !entry.title.trim() || entry.title.length > 240
      || typeof entry.account !== 'string' || entry.account.length > 240
      || typeof entry.theme !== 'string' || !idPattern.test(entry.theme)
      || (entry.sizeTakeover !== 'manual' && entry.sizeTakeover !== 'auto')
      || typeof entry.logo !== 'string' || !validLogo(entry.logo)) return null;
  const preferences = { id: entry.id, title: entry.title, account: entry.account, theme: entry.theme,
    logo: entry.logo, sizeTakeover: sizeTakeoverMode(entry.sizeTakeover) };
  if ('work' in entry) {
    const work = workScope(entry.work);
    if ('machineId' in entry || 'projectId' in entry || !work || !Array.isArray(entry.overrides) || entry.overrides.length > maxOverrides) return null;
    const overrides: SessionOverride[] = [];
    const seen = new Set<string>();
    for (const raw of entry.overrides) {
      const change = object(raw);
      if (!change || !isIdentity(change.session) || typeof change.linked !== 'boolean') return null;
      const key = identityKey(change.session);
      if (seen.has(key)) return null;
      seen.add(key);
      overrides.push({session: identityOf(change.session), linked: change.linked});
    }
    return {...preferences, work, overrides};
  }
  if (typeof entry.projectId !== 'string' || !idPattern.test(entry.projectId)
      || typeof entry.machineId !== 'string' || !idPattern.test(entry.machineId)) return null;
  return {...preferences, projectId: entry.projectId, machineId: entry.machineId};
}

/** Reject the whole read on incomplete data. A partial response cannot establish absence. */
export function readSessionWorkspaces(value: unknown): Snapshot | null {
  const saved = object(value);
  if (!saved || Object.keys(saved).length !== 2 || typeof saved.revision !== 'number' || !Number.isSafeInteger(saved.revision) || saved.revision < 0
      || !Array.isArray(saved.profiles) || saved.profiles.length > maxProfiles) return null;
  const profiles: SessionWorkspace[] = [];
  for (const raw of saved.profiles) {
    const row = profile(raw);
    if (!row || profiles.some(candidate => candidate.id === row.id)) return null;
    profiles.push(row);
  }
  return {revision: saved.revision, profiles};
}

export function workspaceSessionKeys(membership: ProjectMembership, machineId: string): Set<string> {
  const entries = [
    ...(membership.sessions ?? []),
    ...(membership.participations ?? []).flatMap(row => row.target.kind === 'mesh' ? [row.target] : []),
  ];
  return new Set(entries.filter(row => (row.machine_id ?? machineId) === machineId).map(identityKey));
}

/** Work references are historical. Join only against one authoritative live identity for the same agent. */
export function workSessionKeys(recorded: RecordedSessions | null, sessions: readonly SessionChoice[], overrides: readonly SessionOverride[]) {
  const candidates = new Map<string, SessionChoice[]>();
  const add = (agent: string, value: string, session: SessionChoice) => {
    const key = JSON.stringify([agent, value]);
    const rows = candidates.get(key) ?? [];
    if (!rows.some(row => sameIdentity(row, session))) rows.push(session);
    candidates.set(key, rows);
  };
  for (const session of sessions) {
    if (!session.agent) continue;
    add(session.agent, session.name, session);
    if (session.conversation) add(session.agent, session.conversation, session);
  }
  const keys = new Set<string>();
  let ambiguous = false;
  for (const reference of recorded?.sessions ?? []) {
    const matches = (candidates.get(JSON.stringify([reference.agent, reference.name])) ?? []).filter(session =>
      session.conversation === reference.name || (session.name === reference.name && reference.last !== null
        && Date.parse(reference.last) >= session.created * 1000));
    if (matches.length === 1) keys.add(identityKey(matches[0]!));
    else if (matches.length > 1) ambiguous = true;
  }
  // Manual changes are exact-incarnation preferences. Never resolve them by a name or conversation.
  for (const change of overrides) {
    const key = identityKey(change.session);
    if (change.linked) keys.add(key);
    else keys.delete(key);
  }
  return {keys, ambiguous};
}

function workChoices(nodes: readonly TreeNode[], ancestors: readonly string[] = []): Choice[] {
  return nodes.flatMap(node => {
    const path = [...ancestors, node.label].filter(Boolean);
    const children = workChoices(node.children, path);
    return node.kind === 'zone' || !workScope(node) ? children : [{id: node.key, label: path.join(' / '), title: node.label}, ...children];
  });
}

class SessionWorkspaces {
  private saved: Snapshot = {revision: -1, profiles: []};
  private selected: string | null;
  private readonly last = new Map<string, SessionIdentity>();
  private fallback = false;
  private generation = 0;
  private disposed = false;
  readonly ready: Promise<void>;
  private keys = new Set<string>();
  private state: State = 'ready';
  private recorded: RecordedSessions | null = null;
  private nextRefresh = 0;
  private activeRead: AbortController | null = null;
  private dialogRead: AbortController | null = null;
  private dialog: HTMLDialogElement | null = null;
  private switchMenu: { element: HTMLElement; anchor: HTMLButtonElement; listeners: AbortController } | null = null;
  private readonly select: HTMLSelectElement;
  private readonly add: HTMLButtonElement;
  private readonly edit: HTMLButtonElement;
  private readonly manage: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly doc: Document;
  private readonly t: Translate;
  private readonly options: Options;
  private readonly workApi: ReturnType<typeof createWorkApi>;
  private nextField = 0;

  constructor(options: Options) {
    this.options = options;
    this.workApi = createWorkApi(options.request);
    this.selected = options.selection.read();
    this.doc = options.root.ownerDocument;
    this.t = options.translate;
    this.select = this.el('select');
    this.select.id = 'workspace-select';
    this.select.addEventListener('change', () => { this.selectProfile(this.select.value || null); });
    this.add = this.button(this.t('workspaces.create'), () => this.create());
    this.edit = this.button(this.t('workspaces.edit'), () => {
      const current = this.active();
      if (current) this.editWorkspace(current);
    });
    this.manage = this.button(this.t('workspaces.manage'), () => {
      const current = this.active();
      if (current) this.editMembership(current);
    });
    this.status = this.el('p');
    this.status.setAttribute('role', 'status');
    this.status.className = 'mute workspace-status';
    const editor = this.el('div');
    editor.className = 'row';
    editor.append(this.add, this.edit, this.manage);
    editor.hidden = !!options.readOnly;
    options.root.replaceChildren(this.field(this.t('workspaces.current'), this.select),
      this.el('p', this.t('workspaces.shared')), editor, this.status);
    options.root.hidden = false;
    this.renderSelect();
    this.ready = this.refresh(options.initial);
  }

  private el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
    const element = this.doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  }
  private field(label: string, control: HTMLElement): HTMLElement {
    const element = this.el('div');
    element.className = 'workspace-field';
    if (!control.id) control.id = `workspace-field-${++this.nextField}`;
    const caption = this.el('label', label);
    caption.htmlFor = control.id;
    element.append(caption, control);
    return element;
  }
  private button(label: string, action?: () => void): HTMLButtonElement {
    const button = this.el('button', label);
    button.type = 'button';
    button.className = 'btn';
    if (action) button.addEventListener('click', action);
    return button;
  }
  private setOptions(select: HTMLSelectElement, choices: Choice[], value: string) {
    select.replaceChildren(...choices.map(choice => {
      const option = this.el('option', choice.label);
      option.value = choice.id;
      return option;
    }));
    select.value = value;
  }
  private renderSelect() {
    this.setOptions(this.select, [{id: '', label: this.t('workspaces.all')},
      ...(this.selected && !this.active() ? [{id: this.selected, label: this.t('workspaces.unavailable')}] : []),
      ...this.saved.profiles.map(row => ({id: row.id, label: row.title}))], this.selected ?? '');
    this.add.disabled = this.saved.revision < 0 || this.saved.profiles.length >= maxProfiles;
    this.edit.disabled = this.manage.disabled = !this.active();
    this.manage.textContent = this.t(this.active()?.work ? 'workspaces.manageWork' : 'workspaces.manage');
  }
  private setSelection(id: string | null) {
    this.selected = id;
    try { this.options.selection.write(id); }
    catch { this.options.notice?.(this.t('workspaces.storageError')); }
  }
  private apply(snapshot: Snapshot) {
    const previous = this.active();
    if (snapshot.revision !== this.saved.revision) this.closeSwitchMenu(true);
    for (const row of this.saved.profiles) {
      const current = snapshot.profiles.find(candidate => candidate.id === row.id);
      if (!current || workspaceScopeKey(row) !== workspaceScopeKey(current)) this.last.delete(row.id);
    }
    this.saved = snapshot;
    if (this.selected && !this.active()) {
      this.setSelection(null);
      this.fallback = true;
      const message = this.t('workspaces.removed');
      this.options.notice?.(message);
      const status = this.dialog?.querySelector('[role="status"]');
      if (status) status.textContent = message;
    }
    this.activate(previous);
  }
  private activate(previous: SessionWorkspace | null) {
    const current = this.active();
    const changed = previous?.id !== current?.id ||
      (previous && current && workspaceScopeKey(previous) !== workspaceScopeKey(current));
    if (changed) { this.recorded = null; this.keys.clear(); }
    if (current?.work) this.recomputeWorkKeys(current);
    this.renderSelect();
    this.emit(!current ? 'ready' : changed ? 'loading' : this.state);
  }
  async refresh(initial?: Promise<unknown>): Promise<void> {
    const generation = ++this.generation;
    this.nextRefresh = Date.now() + refreshInterval;
    if (this.saved.revision < 0) this.emit('loading');
    try {
      const snapshot = readSessionWorkspaces(await (initial ?? this.readProfiles()));
      if (this.disposed || generation !== this.generation) return;
      if (!snapshot) throw Error('profiles');
      if (snapshot.revision < this.saved.revision) return;
      this.apply(snapshot);
      await this.refreshMembership();
    } catch {
      if (this.disposed || generation !== this.generation) return;
      this.activeRead?.abort();
      this.emit('unavailable');
      this.status.append(this.button(this.t('workspaces.retry'), () => { void this.refresh(); }));
    }
  }
  private async readProfiles() {
    const response = await this.options.request('/api/workspaces', {cache: 'no-store', signal: AbortSignal.timeout(15000)});
    if (response.status !== 200) throw Error('profiles');
    return response.json();
  }
  /** Re-evaluate the exact operation on a newer snapshot after a competing write.
   * Never retry an uncertain write. A refreshed draft still has its original baseline. */
  private async mutate(change: (profiles: SessionWorkspace[]) => SessionWorkspace[], expectedRevision?: number) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.disposed || this.options.readOnly || this.saved.revision < 0) throw Error('unavailable');
      const {revision, profiles} = this.saved;
      if (expectedRevision !== undefined && expectedRevision !== revision) throw Error('conflict');
      const next = change(profiles);
      const response = await this.options.request('/api/workspaces', {method: 'POST', signal: AbortSignal.timeout(15000),
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({revision, profiles: next})});
      if (this.disposed) throw Error('disposed');
      if (response.status === 409) {
        await this.refresh();
        if (expectedRevision !== undefined || this.saved.revision <= revision) break;
        continue;
      }
      if (response.status !== 200) throw Error('save');
      const confirmed = readSessionWorkspaces(await response.json());
      if (this.disposed || !confirmed || confirmed.revision !== revision + 1
          || JSON.stringify(confirmed.profiles) !== JSON.stringify(next)) throw Error('save');
      if (confirmed.revision >= this.saved.revision) {
        ++this.generation;
        this.apply(confirmed);
        void this.refreshMembership();
      }
      return;
    }
    throw Error('conflict');
  }
  private emit(state: State) {
    this.state = state;
    this.status.textContent = state === 'ready' ? (this.fallback ? this.t('workspaces.removed') : '') : this.t(`workspaces.${state}`);
    this.options.onChange(this.active(), state, this.selected);
  }
  private async registry(signal?: AbortSignal): Promise<ProjectRegistry> {
    const capability = await requestProject(this.options.request, {op: 'project_capabilities', version: 1}, signal);
    if (capability.status !== 'ok' || !capability.features?.includes(PROJECT_MEMBERSHIP_FEATURE)) throw Error('capability');
    const list = await requestProject(this.options.request, {op: 'project_list', version: 1}, signal);
    if (list.boot !== capability.boot) throw Error('boot');
    if (list.status === 'uninitialized') return {capability, projects: [], machineId: ''};
    if (list.status !== 'ok' || !list.machine_id || !list.projects) throw Error('registry');
    return {capability, projects: list.projects, machineId: list.machine_id};
  }
  private async membership(registry: ProjectRegistry, projectId: string, signal?: AbortSignal): Promise<Membership> {
    const {capability, machineId} = registry;
    if (!registry.projects.some(row => row.id === projectId)) throw Error('project');
    const read = await requestProject(this.options.request, projectReadRequest(projectId, capability, capability.boot), signal);
    if (read.status !== 'ok' || read.boot !== capability.boot || read.project?.id !== projectId
        || read.machine_id !== machineId || !read.revision || !read.membership) throw Error('membership');
    return {projectId, machineId, boot: read.boot, revision: read.revision, value: read.membership};
  }
  scopeKey(): string | null { const active = this.active(); return active ? workspaceScopeKey(active) : null; }
  active(): SessionWorkspace | null { return this.saved.profiles.find(row => row.id === this.selected) ?? null; }
  includes(session: SessionIdentity | null): boolean {
    return !this.selected || !!session && this.keys.has(identityKey(session));
  }
  remember(session: SessionIdentity) {
    const current = this.active();
    if (current && isIdentity(session) && this.includes(session)) this.last.set(current.id, identityOf(session));
  }
  lastSession(): SessionIdentity | null {
    const current = this.active();
    const last = current && this.last.get(current.id);
    return last && this.includes(last) ? last : null;
  }
  private readWorkSessions(scope: WorkScope, signal?: AbortSignal) {
    return scope.kind === 'product' ? this.workApi.productSessions(scope.id, signal) : this.workApi.projectSessions(scope.id, signal);
  }
  private recomputeWorkKeys(workspace: WorkWorkspace): boolean {
    const result = workSessionKeys(this.recorded, this.options.sessions(), workspace.overrides);
    this.keys = result.keys;
    return result.ambiguous;
  }
  inventoryChanged() {
    if (!this.activeRead && Date.now() >= this.nextRefresh) void this.refresh();
    const active = this.active();
    if (!active?.work) return;
    const priorKeys = this.keys;
    const ambiguous = this.recomputeWorkKeys(active);
    const changed = priorKeys.size !== this.keys.size || [...priorKeys].some(key => !this.keys.has(key));
    if (this.recorded && (this.state === 'ready' || this.state === 'partial')) {
      const state = this.recorded.partial || ambiguous ? 'partial' : 'ready';
      if (state !== this.state || changed) this.emit(state);
    }
  }
  private async refreshMembership(): Promise<void> {
    this.activeRead?.abort();
    const active = this.active();
    if (!active) {
      this.recorded = null;
      this.keys.clear();
      this.activeRead = null;
      return;
    }
    const controller = new AbortController();
    this.activeRead = controller;
    if (this.state !== 'ready' || this.keys.size === 0) this.emit('loading');
    try {
      if (this.options.readOnly) throw Error('membership');
      if (active.work) {
        const read = await this.readWorkSessions(active.work, controller.signal);
        if (controller.signal.aborted) return;
        if (!read.ok) throw Error('work');
        this.recorded = read.value;
        const current = this.active();
        if (!current?.work || workspaceScopeKey(current) !== workspaceScopeKey(active)) return;
        const ambiguous = this.recomputeWorkKeys(current);
        this.emit(read.value.partial || ambiguous ? 'partial' : 'ready');
        return;
      }
      const registry = await this.registry(controller.signal);
      if (registry.machineId !== active.machineId) throw Error('machine');
      const value = await this.membership(registry, active.projectId, controller.signal);
      if (controller.signal.aborted) return;
      this.keys = workspaceSessionKeys(value.value, registry.machineId);
      this.emit(value.value.complete ? 'ready' : 'partial');
    } catch {
      if (controller.signal.aborted) return;
      this.recorded = null;
      this.keys.clear();
      const current = this.active();
      if (current?.work) this.recomputeWorkKeys(current);
      this.emit('unavailable');
    } finally {
      if (this.activeRead === controller) this.activeRead = null;
    }
  }
  toggleSwitchMenu(anchor: HTMLButtonElement, onCreate: () => void, focus: 'current' | 'first' | 'last' = 'current') {
    if (this.switchMenu) { this.closeSwitchMenu(true); return; }
    const element = this.el('div');
    element.className = 'ctx-menu workspace-switch-menu';
    element.id = 'workspace-switch-menu';
    element.setAttribute('role', 'menu');
    element.setAttribute('aria-label', this.t('workspaces.switchMenu'));
    const listeners = new AbortController();
    this.switchMenu = {element, anchor, listeners};
    const choices = [{id: null, label: this.t('workspaces.all')},
      ...this.saved.profiles.map(row => ({id: row.id, label: row.title}))];
    for (const choice of choices) {
      const button = this.button(choice.label, () => { this.closeSwitchMenu(true); this.selectProfile(choice.id); });
      button.setAttribute('role', 'menuitemradio');
      button.setAttribute('aria-label', choice.label);
      button.setAttribute('aria-checked', String(choice.id === this.selected));
      button.tabIndex = -1;
      element.append(button);
    }
    const add = this.button(this.t('workspaces.createMenu'), () => { this.closeSwitchMenu(true); onCreate(); });
    add.setAttribute('role', 'menuitem');
    add.disabled = this.add.disabled;
    if (this.saved.revision < 0) {
      const retry = this.button(this.t('workspaces.retry'), () => { this.closeSwitchMenu(true); void this.refresh(); });
      retry.setAttribute('role', 'menuitem');
      element.append(retry);
    }
    add.tabIndex = -1;
    add.classList.add('workspace-switch-create');
    if (!this.options.readOnly) element.append(add);
    this.doc.body.append(element);
    anchor.setAttribute('aria-expanded', 'true');
    anchor.setAttribute('aria-controls', element.id);
    const win = this.doc.defaultView!;
    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = element.getBoundingClientRect();
    const gap = 4;
    element.style.left = `${Math.max(gap, Math.min(anchorRect.left, win.innerWidth - menuRect.width - gap))}px`;
    element.style.top = `${Math.max(gap, Math.min(anchorRect.bottom + gap, win.innerHeight - menuRect.height - gap))}px`;
    const items = [...element.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const initial = focus === 'first' ? items[0] : focus === 'last' ? items.at(-1)
      : items.find(item => item.getAttribute('aria-checked') === 'true') ?? items[0];
    initial?.focus();
    element.addEventListener('keydown', event => {
      const index = items.indexOf(this.doc.activeElement as HTMLButtonElement);
      if (event.key === 'Escape' || event.key === 'Tab') {
        this.closeSwitchMenu(true);
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
        return;
      }
      const next = event.key === 'ArrowDown' ? (index + 1) % items.length
        : event.key === 'ArrowUp' ? (index + items.length - 1) % items.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : -1;
      if (next < 0) return;
      event.preventDefault(); event.stopPropagation(); items[next]?.focus();
    }, {signal: listeners.signal});
    this.doc.addEventListener('pointerdown', event => {
      const target = event.target as Node;
      if (!element.contains(target) && !anchor.contains(target)) this.closeSwitchMenu(false);
    }, {signal: listeners.signal});
    this.doc.addEventListener('focusin', event => {
      const target = event.target as Node;
      if (!element.contains(target) && !anchor.contains(target)) this.closeSwitchMenu(false);
    }, {signal: listeners.signal});
    win.addEventListener('resize', () => this.closeSwitchMenu(false), {signal: listeners.signal});
  }
  closeSwitchMenu(refocus = false) {
    const menu = this.switchMenu;
    if (!menu) return;
    this.switchMenu = null;
    menu.listeners.abort();
    menu.element.remove();
    menu.anchor.setAttribute('aria-expanded', 'false');
    menu.anchor.removeAttribute('aria-controls');
    if (refocus) menu.anchor.focus();
  }

  private selectProfile(id: string | null) {
    if (id !== null && !this.saved.profiles.some(row => row.id === id)) return;
    const previous = this.active();
    this.fallback = false;
    this.setSelection(id);
    this.activate(previous);
    void this.refreshMembership();
  }
  create() {
    if (!this.options.readOnly && !this.add.disabled) this.editWorkspace(null);
  }
  dispose() {
    this.disposed = true;
    this.closeSwitchMenu();
    this.activeRead?.abort();
    this.dialogRead?.abort();
    this.dialog?.close();
    this.options.root.hidden = true;
    this.options.root.replaceChildren();
  }
  private openDialog(title: string) {
    this.dialog?.close();
    const dialog = this.el('dialog');
    dialog.className = 'workspace-dialog';
    const heading = this.el('h2', title);
    heading.id = 'workspace-dialog-title';
    dialog.setAttribute('aria-labelledby', heading.id);
    const header = this.el('div');
    header.className = 'mailbox-head';
    header.append(heading, this.button(this.t('common.close'), () => dialog.close()));
    const body = this.el('div');
    const status = this.el('p');
    status.className = 'workspace-status mute';
    status.setAttribute('role', 'status');
    dialog.append(header, body, status);
    this.doc.body.append(dialog);
    this.dialog = dialog;
    const controller = new AbortController();
    this.dialogRead = controller;
    dialog.addEventListener('close', () => {
      controller.abort();
      dialog.remove();
      if (this.dialog === dialog) this.dialog = null;
    }, {once: true});
    dialog.showModal();
    return {dialog, body, status, signal: controller.signal};
  }

  private async accounts(signal: AbortSignal): Promise<Choice[]> {
    const response = await this.options.request('/api/config', {signal, cache: 'no-store'});
    if (!response.ok) throw Error('accounts');
    const config = await response.json();
    if (!Array.isArray(config?.accounts) || config.accounts_available === false) throw Error('accounts');
    const accounts = new Map<string, Choice>();
    for (const raw of config.accounts) {
      if (typeof raw?.id === 'string' && raw.id && typeof raw.label === 'string')
        accounts.set(raw.id, {id: raw.id, label: raw.label});
    }
    return [...accounts.values()];
  }
  private editWorkspace(previous: SessionWorkspace | null) {
    const view = this.openDialog(this.t(previous ? 'workspaces.editTitle' : 'workspaces.createTitle'));
    const load = async () => {
      view.body.replaceChildren();
      view.status.textContent = this.t('workspaces.loading');
      try {
        const [products, projects, accounts] = await Promise.all([
          this.workApi.products(view.signal), this.workApi.projects(view.signal), this.accounts(view.signal),
        ]);
        if (view.signal.aborted) return;
        const choices = products.ok && projects.ok
          ? workChoices(buildTree(entryTree(products.value, projects.value), projects.value, null)) : [];
        if (previous && !choices.some(choice => choice.id === workspaceScopeKey(previous))) {
          choices.unshift({id: workspaceScopeKey(previous), title: previous.title,
            label: this.t(previous.work ? 'workspaces.savedScope' : 'workspaces.legacyScope', {name: previous.title})});
        }
        if (!choices.length) {
          view.status.textContent = this.t(products.ok && projects.ok ? 'workspaces.noProjects' : 'workspaces.unavailable');
          view.body.append(this.button(this.t('workspaces.retry'), () => { void load(); }));
          return;
        }
        this.workspaceForm(view, choices, accounts, previous);
        view.status.textContent = !products.ok || !projects.ok ? this.t('workspaces.unavailable')
          : products.value.truncated || projects.value.truncated ? this.t('workspaces.partial') : '';

      } catch {
        if (view.signal.aborted) return;
        view.status.textContent = this.t('workspaces.unavailable');
        view.body.append(this.button(this.t('workspaces.retry'), () => { void load(); }));
      }
    };
    void load();
  }
  private workspaceForm(view: ReturnType<SessionWorkspaces['openDialog']>, projectChoices: Choice[],
    accounts: Choice[], previous: SessionWorkspace | null) {
    // Keep the ID stable when the server may have committed a create but the reply was lost.
    const draftId = previous?.id ?? crypto.randomUUID();
    const form = this.el('form');
    const project = this.el('select');
    this.setOptions(project, projectChoices, previous ? workspaceScopeKey(previous) : projectChoices[0]!.id);
    project.required = true;
    const title = this.el('input');
    title.maxLength = 240;
    title.required = true;
    title.value = previous?.title ?? projectChoices.find(row => row.id === project.value)?.title ?? '';
    let customTitle = previous !== null;
    title.addEventListener('input', () => { customTitle = !!title.value; });
    project.addEventListener('change', () => {
      if (!customTitle) title.value = projectChoices.find(row => row.id === project.value)?.title ?? '';
    });
    const account = this.el('select');
    const savedAccount = previous?.account ?? '';
    if (savedAccount && !accounts.some(row => row.id === savedAccount)) {
      accounts.push({id: savedAccount, label: this.t('new.accountGoneOption', {id: savedAccount})});
    }
    this.setOptions(account, [{id: '', label: this.t('new.accountDefault')}, ...accounts], savedAccount);
    const theme = this.el('select');
    const themes = this.options.themes();
    this.setOptions(theme, themes.length ? themes : [{id: 'default', label: this.t('theme.default')}],
      previous?.theme ?? 'default');
    if (!theme.value) theme.selectedIndex = 0;
    const size = this.el('select');
    this.setOptions(size, (["auto", "manual"] as const).map(id => ({id, label: this.t(`config.sizeTakeover.${id}`)})),
      previous?.sizeTakeover ?? 'auto');
    const file = this.el('input');
    file.type = 'file';
    file.accept = imageTypes.join(',');
    const preview = this.el('img');
    preview.alt = '';
    preview.className = 'workspace-logo-preview';
    let logo = previous?.logo ?? '';
    const removeLogo = this.button(this.t('workspaces.removeLogo'), () => {
      file.value = '';
      logo = '';
      updateLogo();
    });
    let previewUrl: string | null = null;
    const updateLogo = () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = workspaceLogoUrl(logo);
      preview.hidden = !previewUrl;
      removeLogo.hidden = !logo;
      if (previewUrl) preview.src = previewUrl; else preview.removeAttribute('src');
    };
    view.signal.addEventListener('abort', () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, {once: true});
    updateLogo();
    const save = this.button(this.t('common.save'));
    save.type = 'submit';
    save.classList.add('primary');
    file.addEventListener('change', () => {
      const selected = file.files?.[0];
      if (!selected) return;
      if (!selected.size || selected.size > maxLogoBytes || !imageTypes.includes(selected.type)) {
        view.status.textContent = this.t('workspaces.logoError');
        file.value = '';
        return;
      }
      const reader = new FileReader();
      save.disabled = true;
      reader.addEventListener('loadend', () => {
        if (view.signal.aborted) return;
        save.disabled = false;
        if (file.files?.[0] !== selected) return;
        if (typeof reader.result !== 'string' || !validLogo(reader.result)) {
          view.status.textContent = this.t('workspaces.logoError');
          return;
        }
        view.status.textContent = '';
        logo = reader.result;
        updateLogo();
      });
      reader.readAsDataURL(selected);
    });
    const migration = previous && !previous.work ? this.el('p', this.t('workspaces.migrateNotice')) : null;
    if (migration) {
      migration.className = 'mute';
      const update = () => { migration.hidden = project.value === workspaceScopeKey(previous!); };
      project.addEventListener('change', update);
      update();
    }
    form.append(this.field(this.t('workspaces.project'), project), this.field(this.t('workspaces.name'), title),
      this.field(this.t('workspaces.account'), account), this.field(this.t('theme.select'), theme),
      this.field(this.t('workspaces.terminalSize'), size), this.field(this.t('workspaces.logo'), file),
      preview, removeLogo);
    if (migration) form.append(migration);
    form.append(save);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      const [kind, id] = project.value.split(':');
      const scope = workScope({kind, id});
      const target = scope ? {work: scope, overrides: previous?.work && workspaceScopeKey(previous) === project.value ? previous.overrides : []}
        : previous && !previous.work && project.value === workspaceScopeKey(previous)
          ? {projectId: previous.projectId, machineId: previous.machineId} : null;
      let entry = target && profile({id: draftId, title: title.value.trim(),
        ...target, account: account.value, theme: theme.value, sizeTakeover: size.value, logo});
      if (!entry) {
        view.status.textContent = this.t('workspaces.invalid');
        return;
      }
      let conversionRevision: number | undefined;
      if (entry.work && previous && !previous.work) {
        // A native association advances the shared revision before acknowledgement.
        // Never rebase links copied from an older membership read.
        conversionRevision = this.saved.revision;
        save.disabled = true;
        try {
          const registry = await this.registry(view.signal);
          if (registry.machineId !== previous.machineId) throw Error('machine');
          const membership = await this.membership(registry, previous.projectId, view.signal);
          if (!membership.value.complete || view.signal.aborted) throw Error('membership');
          const overrides = [...workspaceSessionKeys(membership.value, registry.machineId)].map(key => {
            const [name, created] = JSON.parse(key);
            return {session: {name, created}, linked: true};
          });
          entry = profile({...entry, overrides});
          if (!entry) throw Error('conflict');
        } catch {
          if (!view.signal.aborted) view.status.textContent = this.t('workspaces.unavailable');
          save.disabled = false;
          return;
        }
        save.disabled = false;
      }
      save.disabled = true;
      const draft = entry;
      const selected = this.selected;
      try {
        await this.mutate(profiles => {
          const current = profiles.find(row => row.id === draft.id);
          if (!previous) {
            if (current || profiles.length >= maxProfiles) throw Error('conflict');
            return [...profiles, draft];
          }
          if (!current || workspaceScopeKey(current) !== workspaceScopeKey(previous)) throw Error('conflict');
          // Apply only edited fields. Preserve a peer's other preferences and exact links.
          const merged = {...draft};
          for (const key of ['title','account','theme','sizeTakeover','logo'] as const) {
            if (draft[key] === previous[key]) Object.assign(merged, {[key]: current[key]});
            else if (current[key] !== previous[key] && current[key] !== draft[key]) throw Error('conflict');
          }
          if (current.work && previous.work && merged.work) {
            if (workspaceScopeKey(current) === workspaceScopeKey(merged)) merged.overrides = current.overrides;
            else if (JSON.stringify(current.overrides) !== JSON.stringify(previous.overrides)) throw Error('conflict');
          }
          return profiles.map(row => row.id === draft.id ? merged : row);
        }, conversionRevision);
        if (view.signal.aborted) return;
        if (!previous && selected === this.selected) this.selectProfile(draft.id);
        view.dialog.close();
      } catch (error) {
        save.disabled = false;
        view.status.textContent = this.t(error instanceof Error && error.message === 'conflict'
          ? 'workspaces.conflict' : 'workspaces.saveError');
      }
    });
    view.body.append(form);
  }
  async updatePreferences(patch: Partial<Pick<SessionWorkspace, 'theme' | 'sizeTakeover'>>): Promise<boolean> {
    const active = this.active();
    if (!active) return false;
    try {
      await this.mutate(profiles => {
        const current = profiles.find(row => row.id === active.id);
        if (!current || workspaceScopeKey(current) !== workspaceScopeKey(active)
          || (patch.theme && current.theme !== active.theme)
          || (patch.sizeTakeover && current.sizeTakeover !== active.sizeTakeover)) throw Error('conflict');
        const updated = profile({...current, ...patch});
        if (!updated) throw Error('invalid');
        return profiles.map(row => row.id === active.id ? updated : row);
      });
      return true;
    } catch { return false; }
  }

  private async saveChanges(membership: Membership, changes: Change[], signal?: AbortSignal): Promise<string | null> {
    const requestId = crypto.randomUUID();
    let result: HostReply;
    try {
      result = await requestProject(this.options.request, {op: 'project_settings', version: 1,
        project_id: membership.projectId, request_id: requestId, boot: membership.boot,
        expected_revision: membership.revision, patch: {session_changes: changes}}, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const status = await requestProject(this.options.request, {op: 'project_status', version: 1,
        project_id: membership.projectId, request_id: requestId}, signal);
      if (status.boot === membership.boot && status.machine_id === membership.machineId
          && status.intent_state === 'confirmed' && status.intent_kind === 'settings' && status.revision)
        // Status confirms the intent but reports the current registry revision.
        // It cannot establish that the remaining draft is still current.
        return null;
      throw error;
    }
    if (result.status !== 'ok' || !result.revision || result.machine_id !== membership.machineId)
      throw Error(result.status === 'conflict' ? 'conflict' : 'save');
    return result.result === 'updated' ? result.revision : null;
  }

  private saveWorkOverrides(updates: readonly { workspace: WorkWorkspace; changes: readonly SessionOverride[] }[]) {
    return this.mutate(profiles => {
      const result = [...profiles];
      for (const {workspace, changes} of updates) {
        const index = result.findIndex(row => row.id === workspace.id);
        const current = result[index];
        if (!current?.work || workspaceScopeKey(current) !== workspaceScopeKey(workspace)) throw Error('conflict');
        const baseline = new Map(workspace.overrides.map(change => [identityKey(change.session), change.linked]));
        const overrides = new Map(current.overrides.map(change => [identityKey(change.session), change]));
        for (const change of changes) {
          const key = identityKey(change.session);
          const linked = overrides.get(key)?.linked;
          if (linked !== baseline.get(key) && linked !== change.linked) throw Error('conflict');
          overrides.set(key, change);
        }
        const entry = profile({...current, overrides: [...overrides.values()]});
        if (!entry) throw Error('invalid');
        result[index] = entry;
      }
      return result;
    });
  }
  /** Native membership and shared profiles are separate stores. Check the target
   * before writing, then advance the shared revision for every confirmed change
   * (including a recovered receipt). A concurrent conversion must not silently
   * commit an older list of links. Never undo a native change on a lost race. */
  private async changeNative(membership: Membership, changes: Change[], targets: SessionWorkspace[], signal?: AbortSignal) {
    const {machineId, projectId} = membership;
    const matches = (row: SessionWorkspace) => row.machineId === machineId && row.projectId === projectId;
    const ids = new Set(targets.filter(matches).map(row => row.id));
    const validate = (profiles: SessionWorkspace[]) => {
      for (const id of ids) {
        if (!profiles.some(row => row.id === id && matches(row))) throw Error('conflict');
      }
      return profiles;
    };
    const snapshot = readSessionWorkspaces(await this.readProfiles());
    if (this.disposed || signal?.aborted || !snapshot || snapshot.revision < this.saved.revision) throw Error('conflict');
    for (const row of snapshot.profiles) if (matches(row)) ids.add(row.id);
    validate(snapshot.profiles);
    const revision = changes.length ? await this.saveChanges(membership, changes, signal) : null;
    try {
      await this.mutate(validate);
    } catch {
      throw Error('nativeUnconfirmed');
    }
    return revision;
  }
  async linkCreated(workspace: SessionWorkspace, session: SessionIdentity): Promise<boolean> {
    if (this.disposed || !isIdentity(session) || this.options.readOnly) return false;
    try {
      const link = {session: identityOf(session), linked: true};
      if (workspace.work) {
        await this.saveWorkOverrides([{workspace, changes: [link]}]);
        return true;
      }
      const registry = await this.registry();
      if (registry.machineId !== workspace.machineId) return false;
      const current = await this.membership(registry, workspace.projectId);
      const linked = workspaceSessionKeys(current.value, registry.machineId).has(identityKey(session));
      await this.changeNative(current, linked ? [] : [link], [workspace]);
      if (this.active()?.projectId === workspace.projectId) await this.refresh();
      return true;
    } catch { return false; }
  }

  private editMembership(workspace: SessionWorkspace) {
    if (workspace.work) { this.editWorkMembership(workspace); return; }
    const view = this.openDialog(this.t('workspaces.manageTitle', {name: workspace.title}));
    const load = async () => {
      view.body.replaceChildren();
      view.status.textContent = this.t('workspaces.loading');
      try {
        const registry = await this.registry(view.signal);
        if (registry.machineId !== workspace.machineId) throw Error('machine');
        const current = await this.membership(registry, workspace.projectId, view.signal);
        if (view.signal.aborted) return;
        const keys = workspaceSessionKeys(current.value, current.machineId);
        const live = new Map(this.options.sessions().filter(isIdentity).map(session => [identityKey(session), session]));
        const form = this.el('form');
        const list = this.el('div');
        list.className = 'workspace-memberships';
        const entries = [...live.values()].map(session => ({
          label: session.label, linked: keys.has(identityKey(session)),
          disabled: !current.value.complete, value: identityOf(session),
        }));
        const absent = [...keys].filter(key => !live.has(key)).length;
        if (entries.length === 0) list.append(this.el('p', this.t('workspaces.noSessions')));
        const editors = entries.map(entry => this.membershipCheckbox(list, entry.label, entry.linked, entry.disabled));
        form.append(list);
        if (absent > 0) form.append(this.el('p', this.t('workspaces.absent', {n: absent})));
        if (!current.value.complete) view.status.textContent = this.t('workspaces.partial');
        else view.status.textContent = '';
        this.membershipFooter(view, form, editors, current.value.complete, load, async () => {
          const changes = entries.flatMap((entry, index) => {
            const linked = editors[index]!.checked;
            return linked === entry.linked ? [] : [{session: entry.value, linked}];
          });
          // A disappearing row cannot become a link to a replacement session.
          const now = new Set(this.options.sessions().map(identityKey));
          if (changes.some(change => !now.has(identityKey(change.session)))) throw Error('conflict');
          if (changes.length) await this.changeNative(current, changes, [workspace], view.signal);
        });
      } catch {
        if (view.signal.aborted) return;
        view.status.textContent = this.t('workspaces.unavailable');
        view.body.append(this.button(this.t('workspaces.retry'), () => { void load(); }));
      }
    };
    void load();
  }

  private editWorkMembership(workspace: WorkWorkspace) {
    const view = this.openDialog(this.t('workspaces.manageTitle', {name: workspace.title}));
    const load = async () => {
      view.body.replaceChildren();
      view.status.textContent = this.t('workspaces.loading');
      await this.refresh();
      if (view.signal.aborted) return;
      const current = this.active();
      if (!current?.work || current.id !== workspace.id || workspaceScopeKey(current) !== workspaceScopeKey(workspace)) {
        view.status.textContent = this.t('workspaces.conflict');
        return;
      }
      const entries = this.options.sessions().map(session => ({session, linked: this.includes(session)}));
      const form = this.el('form');
      const list = this.el('div'); list.className = 'workspace-memberships';
      const editors = entries.map(({session, linked}) => this.membershipCheckbox(list, session.label, linked, false));
      if (!entries.length) list.append(this.el('p', this.t('workspaces.noSessions')));
      form.append(list);
      view.status.textContent = this.state === 'ready' ? '' : this.t(`workspaces.${this.state}`);
      this.membershipFooter(view, form, editors, true, load, async () => {
        const changes = entries.flatMap(({session, linked}, index) => editors[index]!.checked === linked ? []
          : [{session: identityOf(session), linked: editors[index]!.checked}]);
        const now = new Set(this.options.sessions().map(identityKey));
        if (changes.some(change => !now.has(identityKey(change.session)))) throw Error('conflict');
        if (changes.length) await this.saveWorkOverrides([{workspace: current, changes}]);
      }, 'workspaces.workLinkNotice');
    };
    void load();
  }

  private editWorkSession(session: SessionChoice) {
    const view = this.openDialog(this.t('workspaces.sessionTitle', {name: session.label}));
    const load = async () => {
      view.body.replaceChildren(this.button(this.t('workspaces.legacyProjects'), () => this.editNativeSession(session)));
      view.status.textContent = this.t('workspaces.loading');
      const workspaces = this.saved.profiles.filter((row): row is WorkWorkspace => !!row.work);
      const entries = await Promise.all(workspaces.map(async workspace => {
        const result = await this.readWorkSessions(workspace.work, view.signal);
        const computed = workSessionKeys(result.ok ? result.value : null, this.options.sessions(), workspace.overrides);
        return {workspace, linked: computed.keys.has(identityKey(session)), partial: !result.ok || result.value.partial || computed.ambiguous};
      }));
      if (view.signal.aborted) return;
      const form = this.el('form');
      const list = this.el('div'); list.className = 'workspace-memberships';
      const editors = entries.map(({workspace, linked}) => this.membershipCheckbox(list, workspace.title, linked, false));
      form.append(list);
      view.status.textContent = entries.some(entry => entry.partial) ? this.t('workspaces.partial') : '';
      this.membershipFooter(view, form, editors, true, load, async () => {
        const updates = entries.flatMap(({workspace, linked}, index) => editors[index]!.checked === linked ? []
          : [{workspace, changes: [{session: identityOf(session), linked: editors[index]!.checked}]}]);
        if (!this.options.sessions().some(row => sameIdentity(row, session))) throw Error('conflict');
        if (updates.length) await this.saveWorkOverrides(updates);
      }, 'workspaces.workLinkNotice');
    };
    void load();
  }

  editSession(session: SessionChoice) {
    if (!isIdentity(session) || this.options.readOnly) return;
    if (this.saved.revision < 0) { this.options.notice?.(this.t('workspaces.unavailable')); return; }
    const active = this.active();
    if ((active?.work || !active) && this.saved.profiles.some(row => row.work)) { this.editWorkSession(session); return; }
    this.editNativeSession(session);
  }
  private editNativeSession(session: SessionChoice) {
    const view = this.openDialog(this.t('workspaces.sessionTitle', {name: session.label}));
    const load = async () => {
      view.body.replaceChildren();
      view.status.textContent = this.t('workspaces.loading');
      try {
        const registry = await this.registry(view.signal);
        const targets = this.saved.profiles;
        const byProject: Membership[] = [];
        for (let index = 0; index < registry.projects.length; index += 4) {
          const page = await Promise.all(registry.projects.slice(index, index + 4)
            .map(project => this.membership(registry, project.id, view.signal)));
          if (view.signal.aborted) return;
          byProject.push(...page);
        }
        if (!byProject.length) {
          view.status.textContent = this.t('workspaces.noNativeProjects');
          return;
        }
        if (new Set(byProject.map(item => item.revision)).size !== 1) throw Error('conflict');
        const form = this.el('form');
        const list = this.el('div');
        list.className = 'workspace-memberships';
        const linked = byProject.map(item => workspaceSessionKeys(item.value, item.machineId).has(identityKey(session)));
        const editors = registry.projects.map((project, index) =>
          this.membershipCheckbox(list, project.title, linked[index]!, !byProject[index]!.value.complete));
        form.append(list);
        view.status.textContent = byProject.every(item => item.value.complete) ? '' : this.t('workspaces.partial');
        this.membershipFooter(view, form, editors, byProject.some(item => item.value.complete), load, async () => {
          let revision: string | null = byProject[0]!.revision;
          for (const [index, editor] of editors.entries()) {
            if (editor.dataset.readOnly || editor.checked === linked[index]) continue;
            if (!revision || view.signal.aborted
                || !this.options.sessions().some(row => sameIdentity(row, session))) throw Error('conflict');
            revision = await this.changeNative({...byProject[index]!, revision},
              [{session: identityOf(session), linked: editor.checked}], targets, view.signal);
          }
        });
      } catch {
        if (view.signal.aborted) return;
        view.status.textContent = this.t('workspaces.unavailable');
        view.body.append(this.button(this.t('workspaces.retry'), () => { void load(); }));
      }
    };
    void load();
  }

  private membershipCheckbox(list: HTMLElement, label: string, linked: boolean, disabled: boolean) {
    const checkbox = this.el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = linked;
    checkbox.disabled = disabled;
    if (disabled) checkbox.dataset.readOnly = 'true';
    const item = this.el('label');
    item.append(checkbox, this.el('span', label));
    list.append(item);
    return checkbox;
  }
  private membershipFooter(view: ReturnType<SessionWorkspaces['openDialog']>, form: HTMLFormElement,
    editors: HTMLInputElement[], writable: boolean, reload: () => Promise<void>, update: () => Promise<void>, noticeKey = 'workspaces.unlinkNotice') {
    const save = this.button(this.t('common.save'));
    save.type = 'submit';
    save.classList.add('primary');
    save.disabled = !writable;
    const notice = this.el('p', this.t(noticeKey));
    notice.className = 'mute';
    form.append(notice, save);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      for (const editor of editors) editor.disabled = true;
      void update().then(() => view.dialog.close()).catch(error => {
        if (view.signal.aborted) return;
        const reason = error instanceof Error ? error.message : '';
        view.status.textContent = this.t(reason === 'conflict' ? 'workspaces.conflict'
          : reason === 'nativeUnconfirmed' ? 'workspaces.nativeUnconfirmed' : 'workspaces.saveError');
        if (noticeKey === 'workspaces.workLinkNotice') {
          save.disabled = false;
          for (const editor of editors) editor.disabled = false;
        }
        form.append(this.button(this.t('workspaces.reload'), () => { void reload(); }));
      }).finally(() => { void this.refresh(); });
    });
    view.body.append(form);
  }
}

export function mountSessionWorkspaces(options: Options) { return new SessionWorkspaces(options); }
