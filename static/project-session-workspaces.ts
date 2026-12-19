// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { PROJECT_MEMBERSHIP_FEATURE, projectReadRequest, requestProject } from './project-host.ts';
import type { HostReply, ProjectHTTP, ProjectMembership, ProjectSummary } from './project-host.ts';
import type { ProjectSession } from './project-catalog.ts';
import { sizeTakeoverMode } from './size-takeover.ts';
import type { SizeTakeoverMode } from './size-takeover.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;
type Choice = { id: string; label: string };
type SessionIdentity = Pick<ProjectSession, 'name' | 'created'>;
type SessionChoice = SessionIdentity & { label: string };
type State = 'loading' | 'ready' | 'partial' | 'unavailable';
type Options = {
  root: HTMLElement;
  request: ProjectHTTP;
  translate: Translate;
  storage: { read(): unknown; write(value: unknown): boolean };
  sessions(): SessionChoice[];
  themes(): Choice[];
  onChange(workspace: SessionWorkspace | null, state: State): void;
};
export type SessionWorkspace = {
  id: string;
  title: string;
  projectId: string;
  machineId: string;
  account: string;
  theme: string;
  sizeTakeover: SizeTakeoverMode;
  logo: string;
};
type SavedWorkspaces = {
  active: string | null;
  profiles: SessionWorkspace[];
  last: Record<string, SessionIdentity>;
};
type ProjectRegistry = {
  capability: HostReply;
  machineId: string;
  projects: ProjectSummary[];
};
type Membership = { projectId: string; machineId: string; boot: string; revision: string; value: ProjectMembership };
type Change = { session: ProjectSession; linked: boolean };

const maxProfiles = 20;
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
function profile(value: unknown): SessionWorkspace | null {
  const entry = object(value);
  if (!entry || typeof entry.id !== 'string' || !idPattern.test(entry.id)
      || typeof entry.projectId !== 'string' || !idPattern.test(entry.projectId)
      || typeof entry.machineId !== 'string' || !idPattern.test(entry.machineId)
      || typeof entry.title !== 'string' || !entry.title.trim() || entry.title.length > 240
      || typeof entry.account !== 'string' || entry.account.length > 240
      || typeof entry.theme !== 'string' || !idPattern.test(entry.theme)
      || typeof entry.logo !== 'string' || !validLogo(entry.logo)) return null;
  return { id: entry.id, projectId: entry.projectId, machineId: entry.machineId, title: entry.title,
    account: entry.account, theme: entry.theme, logo: entry.logo, sizeTakeover: sizeTakeoverMode(entry.sizeTakeover) };
}

export function readSessionWorkspaces(value: unknown): SavedWorkspaces {
  const saved = object(value);
  const profiles: SessionWorkspace[] = [];
  if (Array.isArray(saved?.profiles)) {
    for (const raw of saved.profiles.slice(0, maxProfiles)) {
      const row = profile(raw);
      if (row && !profiles.some(candidate => candidate.id === row.id)) profiles.push(row);
    }
  }
  const last = object(saved?.last);
  const active = profiles.some(row => row.id === saved?.active) ? saved!.active as string : null;
  const identities = profiles.flatMap(row => {
    const identity = last?.[row.id];
    return isIdentity(identity) ? [[row.id, identityOf(identity)] as const] : [];
  });
  return { active, profiles, last: Object.fromEntries(identities) };
}

export function workspaceSessionKeys(membership: ProjectMembership, machineId: string): Set<string> {
  const entries = [
    ...(membership.sessions ?? []),
    ...(membership.participations ?? []).flatMap(row => row.target.kind === 'mesh' ? [row.target] : []),
  ];
  return new Set(entries.filter(row => (row.machine_id ?? machineId) === machineId).map(identityKey));
}

class SessionWorkspaces {
  private saved: SavedWorkspaces;
  private keys = new Set<string>();
  private state: State = 'ready';
  private activeRead: AbortController | null = null;
  private dialogRead: AbortController | null = null;
  private dialog: HTMLDialogElement | null = null;
  private readonly select: HTMLSelectElement;
  private readonly add: HTMLButtonElement;
  private readonly edit: HTMLButtonElement;
  private readonly manage: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly doc: Document;
  private readonly t: Translate;
  private readonly options: Options;
  private nextField = 0;

  constructor(options: Options) {
    this.options = options;
    this.saved = readSessionWorkspaces(options.storage.read());
    this.doc = options.root.ownerDocument;
    this.t = options.translate;
    this.select = this.el('select');
    this.select.id = 'workspace-select';
    this.select.addEventListener('change', () => {
      this.switchTo({...this.saved, active: this.select.value || null});
    });
    this.add = this.button(this.t('workspaces.create'), () => this.editWorkspace(null));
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
    options.root.replaceChildren(this.field(this.t('workspaces.current'), this.select), editor, this.status);
    options.root.hidden = false;
    this.renderSelect();
    void this.refresh();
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
      ...this.saved.profiles.map(row => ({id: row.id, label: row.title}))], this.saved.active ?? '');
    this.add.disabled = this.saved.profiles.length >= maxProfiles;
    this.edit.disabled = this.manage.disabled = this.saved.active === null;
  }
  private commit(next: SavedWorkspaces, status = this.status): boolean {
    if (!this.options.storage.write(next)) {
      status.textContent = this.t('workspaces.storageError');
      this.renderSelect();
      return false;
    }
    this.saved = next;
    this.renderSelect();
    return true;
  }
  private emit(state: State) {
    this.state = state;
    this.status.textContent = state === 'ready' ? '' : this.t(`workspaces.${state}`);
    this.options.onChange(this.active(), state);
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
  active(): SessionWorkspace | null { return this.saved.profiles.find(row => row.id === this.saved.active) ?? null; }
  includes(session: SessionIdentity | null): boolean {
    return !this.active() || !!session && this.keys.has(identityKey(session));
  }
  remember(session: SessionIdentity) {
    const current = this.active();
    if (!current || !isIdentity(session) || !this.includes(session)
        || sameIdentity(this.saved.last[current.id] ?? {name: '', created: 0}, session)) return;
    this.commit({...this.saved, last: {...this.saved.last, [current.id]: identityOf(session)}});
  }
  lastSession(): SessionIdentity | null {
    const current = this.active();
    const last = current && this.saved.last[current.id];
    return last && this.includes(last) ? last : null;
  }
  async refresh(): Promise<void> {
    this.activeRead?.abort();
    const active = this.active();
    if (!active) {
      this.keys.clear();
      this.emit('ready');
      return;
    }
    const controller = new AbortController();
    this.activeRead = controller;
    if (this.state !== 'ready' || this.keys.size === 0) this.emit('loading');
    try {
      const registry = await this.registry(controller.signal);
      if (registry.machineId !== active.machineId) throw Error('machine');
      const value = await this.membership(registry, active.projectId, controller.signal);
      if (controller.signal.aborted) return;
      this.keys = workspaceSessionKeys(value.value, registry.machineId);
      this.emit(value.value.complete ? 'ready' : 'partial');
    } catch {
      if (controller.signal.aborted) return;
      this.keys.clear();
      this.emit('unavailable');
    }
  }
  private switchTo(next: SavedWorkspaces, status = this.status): boolean {
    const current = this.active();
    const selected = next.profiles.find(row => row.id === next.active);
    const changed = selected?.id !== current?.id || selected?.projectId !== current?.projectId;
    if (!this.commit(next, status)) return false;
    if (changed) this.keys.clear();
    void this.refresh();
    return true;
  }
  storageChanged() {
    this.saved = readSessionWorkspaces(this.options.storage.read());
    this.keys.clear();
    this.renderSelect();
    void this.refresh();
  }
  dispose() {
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
        const [registry, accounts] = await Promise.all([this.registry(view.signal), this.accounts(view.signal)]);
        if (view.signal.aborted) return;
        if (!registry.projects.length) {
          view.status.textContent = this.t('workspaces.noProjects');
          return;
        }
        if (previous && previous.machineId !== registry.machineId) throw Error('machine');
        this.workspaceForm(view, registry, accounts, previous);
        view.status.textContent = '';
      } catch {
        if (view.signal.aborted) return;
        view.status.textContent = this.t('workspaces.unavailable');
        view.body.append(this.button(this.t('workspaces.retry'), () => { void load(); }));
      }
    };
    void load();
  }
  private workspaceForm(view: ReturnType<SessionWorkspaces['openDialog']>, registry: ProjectRegistry,
    accounts: Choice[], previous: SessionWorkspace | null) {
    const form = this.el('form');
    const project = this.el('select');
    const projectChoices = registry.projects.map(({id, title}) => ({id, label: title}));
    this.setOptions(project, projectChoices, previous?.projectId ?? projectChoices[0]!.id);
    project.required = true;
    const title = this.el('input');
    title.maxLength = 240;
    title.required = true;
    title.value = previous?.title ?? registry.projects.find(row => row.id === project.value)?.title ?? '';
    let customTitle = previous !== null;
    title.addEventListener('input', () => { customTitle = !!title.value; });
    project.addEventListener('change', () => {
      if (!customTitle) title.value = registry.projects.find(row => row.id === project.value)?.title ?? '';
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
    const updateLogo = () => {
      preview.hidden = removeLogo.hidden = !logo;
      if (logo) preview.src = logo; else preview.removeAttribute('src');
    };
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
    form.append(this.field(this.t('workspaces.project'), project), this.field(this.t('workspaces.name'), title),
      this.field(this.t('workspaces.account'), account), this.field(this.t('theme.select'), theme),
      this.field(this.t('workspaces.terminalSize'), size), this.field(this.t('workspaces.logo'), file),
      preview, removeLogo, save);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const entry = profile({id: previous?.id ?? crypto.randomUUID(), title: title.value.trim(),
        projectId: project.value, machineId: registry.machineId, account: account.value, theme: theme.value,
        sizeTakeover: size.value, logo});
      if (!entry) {
        view.status.textContent = this.t('workspaces.invalid');
        return;
      }
      const profiles = previous
        ? this.saved.profiles.map(row => row.id === previous.id ? entry : row)
        : [...this.saved.profiles, entry];
      if (this.switchTo({...this.saved, profiles, active: entry.id}, view.status)) view.dialog.close();
    });
    view.body.append(form);
  }
  updatePreferences(patch: Partial<Pick<SessionWorkspace, 'theme' | 'sizeTakeover'>>): boolean {
    const current = this.active();
    if (!current) return false;
    const updated = profile({...current, ...patch});
    if (!updated || !this.commit({...this.saved, profiles: this.saved.profiles.map(row => row.id === updated.id ? updated : row)}))
      return false;
    this.emit(this.state);
    return true;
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

  async linkCreated(workspace: SessionWorkspace, session: SessionIdentity): Promise<boolean> {
    if (!isIdentity(session)) return false;
    const registry = await this.registry().catch(() => null);
    if (!registry || registry.machineId !== workspace.machineId) return false;
    try {
      const current = await this.membership(registry, workspace.projectId);
      if (!workspaceSessionKeys(current.value, registry.machineId).has(identityKey(session))) {
        await this.saveChanges(current, [{session: identityOf(session), linked: true}]);
      }
      if (this.active()?.projectId === workspace.projectId) await this.refresh();
      return true;
    } catch { return false; }
  }

  private editMembership(workspace: SessionWorkspace) {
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
          if (changes.length) await this.saveChanges(current, changes, view.signal);
        });
      } catch {
        if (view.signal.aborted) return;
        view.status.textContent = this.t('workspaces.unavailable');
        view.body.append(this.button(this.t('workspaces.retry'), () => { void load(); }));
      }
    };
    void load();
  }

  editSession(session: SessionChoice) {
    if (!isIdentity(session)) return;
    const view = this.openDialog(this.t('workspaces.sessionTitle', {name: session.label}));
    const load = async () => {
      view.body.replaceChildren();
      view.status.textContent = this.t('workspaces.loading');
      try {
        const registry = await this.registry(view.signal);
        const byProject: Membership[] = [];
        for (let index = 0; index < registry.projects.length; index += 4) {
          const page = await Promise.all(registry.projects.slice(index, index + 4)
            .map(project => this.membership(registry, project.id, view.signal)));
          if (view.signal.aborted) return;
          byProject.push(...page);
        }
        if (!byProject.length) {
          view.status.textContent = this.t('workspaces.noProjects');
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
            revision = await this.saveChanges({...byProject[index]!, revision},
              [{session: identityOf(session), linked: editor.checked}], view.signal);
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
    editors: HTMLInputElement[], writable: boolean, reload: () => Promise<void>, update: () => Promise<void>) {
    const save = this.button(this.t('common.save'));
    save.type = 'submit';
    save.classList.add('primary');
    save.disabled = !writable;
    const notice = this.el('p', this.t('workspaces.unlinkNotice'));
    notice.className = 'mute';
    form.append(notice, save);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      for (const editor of editors) editor.disabled = true;
      void update().then(() => view.dialog.close()).catch(error => {
        if (view.signal.aborted) return;
        view.status.textContent = this.t(error instanceof Error && error.message === 'conflict'
          ? 'workspaces.conflict' : 'workspaces.saveError');
        form.append(this.button(this.t('workspaces.reload'), () => { void reload(); }));
      }).finally(() => { void this.refresh(); });
    });
    view.body.append(form);
  }
}

export function mountSessionWorkspaces(options: Options) { return new SessionWorkspaces(options); }
