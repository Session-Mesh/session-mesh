// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type { ConfigTranslate } from './config-panel.ts';
import type { ShellSection } from './settings-shell.ts';

const path = '/api/forge-watch';
const github = 'github.com', gitlab = 'gitlab.com';
export const githubTokenUrl = 'https://github.com/settings/personal-access-tokens/new'
  + '?name=Session%20Mesh%20forge%20watch&expires_in=90&pull_requests=read&actions=read&issues=read';
type Alias = string | null;
type Account = { host: string; account: Alias; revision: string; automaticWatch: boolean; gitlab: GitLab | null };
type GitLab = { available: boolean; active: boolean; expiresAt: string | null; selfRotate: boolean; dueReminder: string | null };
type Selection = { mode: 'inherit' } | { mode: 'account'; account: Alias };
type Project = { id: string; title: string; host: string; selection: Selection };
type Configuration = { hosts: string[]; accounts: Account[]; defaults: Map<string, Alias>; projects: Project[] };
type Ports = { t: ConfigTranslate; allowed: () => boolean; request: (target: string, init?: RequestInit) => Promise<Response> };
type Focus = { action: string; key?: string };
type Editor = { kind: 'add'; host: string; button: HTMLButtonElement } | { kind: 'replace'; row: Account; button: HTMLButtonElement };

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(record) : [];
const hostName = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9.:-]{0,253}$/.test(value);
const alias = (value: unknown): value is Alias => value === null || typeof value === 'string' && value !== 'default' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
const key = (host: string, account: Alias): string => JSON.stringify([host, account]);
const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const thresholds = ['7d', '1d', '6h', '1h'];

function gitlabMetadata(value: unknown): GitLab {
  const row = record(value);
  return { available: row.available === true, active: row.active === true,
    expiresAt: typeof row.expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.expiresAt) ? row.expiresAt : null,
    selfRotate: row.selfRotate === true,
    dueReminder: typeof row.dueReminder === 'string' && thresholds.includes(row.dueReminder) ? row.dueReminder : null };
}
function configuration(value: unknown): Configuration | null {
  const root = record(value);
  if (!Array.isArray(root.hosts) || !Array.isArray(root.accounts) || !Array.isArray(root.defaults) || !Array.isArray(root.projects)) return null;
  const hosts = [...new Set(root.hosts.filter(hostName))];
  const accounts: Account[] = [], seen = new Set<string>();
  for (const row of rows(root.accounts)) {
    if (!hostName(row.host) || !hosts.includes(row.host) || !alias(row.account) || !revision(row.revision)
        || typeof row.automaticWatch !== 'boolean') continue;
    const id = key(row.host, row.account);
    if (seen.has(id)) continue;
    seen.add(id);
    accounts.push({host: row.host, account: row.account, revision: row.revision, automaticWatch: row.automaticWatch,
      gitlab: row.host === gitlab ? gitlabMetadata(row.gitlab) : null});
  }
  const defaults = new Map<string, Alias>();
  for (const row of rows(root.defaults)) if (hostName(row.host) && hosts.includes(row.host) && alias(row.account)) defaults.set(row.host, row.account);
  const projects: Project[] = [];
  for (const row of rows(root.projects)) {
    if (typeof row.id !== 'string' || !row.id || row.id.length > 80 || typeof row.title !== 'string' || row.title.length > 240
        || !hostName(row.host) || !hosts.includes(row.host)) continue;
    const detail = record(row.selection);
    const selection: Selection | null = detail.mode === 'inherit' ? {mode: 'inherit'}
      : detail.mode === 'account' && alias(detail.account) ? {mode: 'account', account: detail.account} : null;
    if (selection !== null) projects.push({id: row.id, title: row.title, host: row.host, selection});
  }
  return {hosts, accounts, defaults, projects};
}

const errors: Readonly<Record<string, string>> = {
  invalid_fields: 'forgeRenew.invalid', not_found: 'forgeRenew.changed', credential_changed: 'forgeRenew.changed',
  renewal_busy: 'forgeRenew.busy', github_identity_unverified: 'forgeRenew.githubIdentity',
  github_token_rejected: 'forgeRenew.githubRejected', github_account_mismatch: 'forgeRenew.githubMismatch',
  gitlab_shared_credential: 'forgeRenew.gitlabShared', gitlab_rotation_rejected: 'forgeRenew.gitlabRejected',
  gitlab_rotation_unknown: 'forgeRenew.gitlabRecovery', gitlab_recovery_required: 'forgeRenew.gitlabRecovery',
  gitlab_marker_cleanup_required: 'forgeRenew.gitlabMarkerCleanup', credential_write_failed: 'forgeRenew.writeFailed',
  account_exists: 'forgeConfig.accountExists', account_token_rejected: 'forgeConfig.tokenRejected',
  gitlab_identity_unverified: 'forgeConfig.gitlabIdentity', gitlab_token_rejected: 'forgeConfig.tokenRejected',
  gitlab_rotation_required: 'forgeConfig.gitlabRotationRequired',
  gitlab_account_mismatch: 'forgeConfig.gitlabMismatch', account_unavailable: 'forgeConfig.accountUnavailable',
  project_host_mismatch: 'forgeConfig.projectChanged', project_unavailable: 'forgeConfig.projectChanged',
  project_host_unavailable: 'forgeConfig.projectChanged',
};

/** A section of the Configuration shell. The credential form is transient; snapshots hold only the
 * sanitized API response. Pending writes outlive navigation so that an uncertain rotation cannot
 * be repeated after returning to this section. */
export class ForgeConfigPanel {
  private readonly accounts: HTMLElement;
  private readonly projects: HTMLElement;
  private readonly accountBody: HTMLElement;
  private readonly projectBody: HTMLElement;
  private readonly status: HTMLElement;
  private readonly form: HTMLFormElement;
  private readonly hostField: HTMLElement;
  private readonly hostSelect: HTMLSelectElement;
  private readonly aliasField: HTMLElement;
  private readonly aliasInput: HTMLInputElement;
  private readonly token: HTMLInputElement;
  private readonly guide: HTMLElement;
  private readonly editorStatus: HTMLElement;
  private readonly add: HTMLButtonElement;
  private active = false;
  private generation = 0;
  private read: AbortController | null = null;
  private data: Configuration | null = null;
  private pending = false;
  private editor: Editor | null = null;
  private readonly staticLabels: {node: HTMLElement; key: string; attr?: string}[] = [];
  private results = new Map<string, string>();
  private rejected = new Map<string, { revision: string; result: string }>();
  private recovery = new Map<string, string>();

  private readonly doc: Document;
  private readonly ports: Ports;
  constructor(doc: Document, ports: Ports) {
    this.doc = doc; this.ports = ports;
    const {t} = ports;
    this.accounts = this.make('section', 'config-section config-card forge-config');
    this.accounts.id = 'forge-watch-credentials-panel';
    const head = this.make('div', 'forge-config-heading');
    this.add = this.button(t('forgeConfig.add'), {action: 'add'});
    this.add.disabled = true;
    this.add.setAttribute('aria-controls', 'forge-watch-github-form'); this.add.setAttribute('aria-expanded', 'false');
    this.add.addEventListener('click', () => {
      const host = this.data?.hosts[0];
      if (host && this.usable()) this.edit({kind: 'add', host, button: this.add});
    });
    const heading = this.make('h4', '', t('forgeConfig.accounts')); heading.tabIndex = -1;
    this.staticLabels.push({node: heading, key: 'forgeConfig.accounts'}, {node: this.add, key: 'forgeConfig.add'});
    head.append(heading, this.add);
    this.status = this.note(''); this.status.id = 'forge-watch-credentials-status';
    this.accountBody = this.make('div'); this.accountBody.id = 'forge-watch-credentials-body';
    this.form = this.make('form', 'forge-credential-form'); this.form.id = 'forge-watch-github-form';
    this.form.autocomplete = 'off'; this.form.hidden = true;
    this.hostSelect = this.make('select');
    this.hostField = this.field(t('forgeConfig.host'), this.hostSelect);
    this.aliasInput = this.make('input'); this.aliasInput.autocomplete = 'off'; this.aliasInput.maxLength = 32;
    this.aliasInput.spellcheck = false; this.aliasInput.autocapitalize = 'off'; this.aliasInput.pattern = '[a-z][a-z0-9_\\-]{0,31}';
    this.aliasField = this.field(t('forgeConfig.alias'), this.aliasInput);
    const aliasHint = this.make('small', 'mute', t('forgeConfig.aliasHint')); aliasHint.id = 'forge-account-alias-hint';
    this.aliasInput.setAttribute('aria-describedby', aliasHint.id); this.aliasField.append(aliasHint);
    this.staticLabels.push({node: aliasHint, key: 'forgeConfig.aliasHint'});
    this.token = this.make('input'); this.token.id = 'forge-watch-github-token'; this.token.type = 'password';
    this.token.autocomplete = 'off'; this.token.spellcheck = false; this.token.autocapitalize = 'off'; this.token.required = true;
    this.token.maxLength = 4095;
    this.guide = this.make('div', 'forge-credential-guide');
    this.editorStatus = this.note('');
    const save = this.button(t('forgeRenew.githubSave')); save.type = 'submit';
    const cancel = this.button(t('common.cancel')); cancel.classList.add('ghost');
    cancel.addEventListener('click', () => this.clearEditor()?.button.focus());
    const actions = this.make('div', 'forge-config-actions'); actions.append(save, cancel);
    const tokenField = this.field(t('forgeRenew.githubToken'), this.token);
    this.form.append(this.hostField, this.aliasField, this.guide, tokenField, actions, this.editorStatus);
    for (const [field, control, label] of [[this.hostField, this.hostSelect, 'forgeConfig.host'],
      [this.aliasField, this.aliasInput, 'forgeConfig.alias'], [tokenField, this.token, 'forgeRenew.githubToken']] as const) {
      this.staticLabels.push({node: field.firstElementChild as HTMLElement, key: label}, {node: control, key: label, attr: 'aria-label'});
    }
    this.staticLabels.push({node: save, key: 'forgeRenew.githubSave'}, {node: cancel, key: 'common.cancel'});
    this.hostSelect.addEventListener('change', () => { this.token.value = ''; this.renderGuide(this.hostSelect.value, false); });
    this.form.addEventListener('submit', event => { event.preventDefault(); void this.submit(); });
    this.accounts.append(head, this.status, this.accountBody, this.form);
    this.projects = this.make('section', 'config-section config-card forge-config');
    this.projectBody = this.make('div');
    const projectHeading = this.make('h4', '', t('forgeConfig.projects'));
    this.staticLabels.push({node: projectHeading, key: 'forgeConfig.projects'});
    this.projects.append(projectHeading, this.projectBody);
  }

  section(t: ConfigTranslate): ShellSection | null {
    if (!this.ports.allowed()) return null;
    for (const {node, key, attr} of this.staticLabels) {
      if (attr) node.setAttribute(attr, t(key)); else node.textContent = t(key);
    }
    return {id: 'forges', title: t('config.section.forges'), cards: [this.accounts, this.projects],
      activate: () => this.open(), deactivate: () => this.close()};
  }

  private make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', content?: string): HTMLElementTagNameMap[K] {
    const node = this.doc.createElement(tag); node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }
  private button(text: string, focus?: Focus): HTMLButtonElement {
    const button = this.make('button', 'btn', text); button.type = 'button';
    if (focus) this.mark(button, focus);
    return button;
  }
  private note(message: string): HTMLElement {
    const element = this.make('p', 'mute', message); element.setAttribute('role', 'status'); return element;
  }
  private field(label: string, control: HTMLElement): HTMLElement {
    const element = this.make('label', 'forge-config-field');
    if (!control.hasAttribute('aria-label')) control.setAttribute('aria-label', label);
    element.append(this.make('span', '', label), control); return element;
  }
  private mark(node: HTMLElement, focus: Focus): void {
    node.dataset.forgeAction = focus.action; if (focus.key !== undefined) node.dataset.forgeKey = focus.key;
  }
  private restore(focus?: Focus): void {
    if (!focus) return;
    const controls = [...this.accounts.querySelectorAll<HTMLElement>('[data-forge-action]'), ...this.projects.querySelectorAll<HTMLElement>('[data-forge-action]')];
    const target = controls.find(node => node.dataset.forgeAction === focus.action && node.dataset.forgeKey === focus.key);
    if (target && !target.matches(':disabled')) target.focus();
    else (this.accounts.querySelector<HTMLElement>('h4'))?.focus();
  }
  private usable(): boolean { return this.active && this.ports.allowed() && !this.pending; }
  open(): void {
    if (this.active || !this.ports.allowed()) return;
    this.active = true; this.generation++;
    void this.load();
  }
  close(): boolean {
    const active = this.active;
    this.active = false; this.generation++; this.read?.abort(); this.read = null;
    this.clearEditor(); this.data = null; this.results.clear(); this.accountBody.replaceChildren(); this.projectBody.replaceChildren();
    this.status.textContent = ''; this.add.disabled = true;
    return active;
  }
  private async load(message?: string, focus?: Focus): Promise<void> {
    const read = new AbortController(); this.read?.abort(); this.read = read;
    const current = () => this.active && this.ports.allowed() && !read.signal.aborted;
    this.clearEditor(); this.data = null; this.accountBody.replaceChildren(); this.projectBody.replaceChildren();
    this.add.disabled = true; this.status.textContent = this.ports.t('forgeRenew.loading');
    try {
      const response = await this.ports.request(`${path}/configuration`, {mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: read.signal});
      const data = response.ok ? configuration(await response.json()) : null;
      if (!current()) return;
      if (!data) throw new Error();
      this.data = data; this.results.clear();
      for (const account of data.accounts) {
        const id = key(account.host, account.account);
        if (this.rejected.get(id)?.revision !== account.revision) this.rejected.delete(id);
      }
      this.render(); this.status.textContent = message ? this.ports.t(message) : '';
      this.restore(focus);
    } catch {
      if (current()) {
        const failure = this.ports.t('forgeRenew.loadFailed');
        this.status.textContent = message ? `${this.ports.t(message)} ${failure}` : failure;
        this.restore(focus);
      }
    } finally { if (this.read === read) this.read = null; }
  }
  private accountLabel(account: Alias): string {
    const {t} = this.ports;
    return account === null ? t('forgeConfig.implicit') : t('forgeRenew.account', {account});
  }
  private accountOptions(select: HTMLSelectElement, host: string, selected: Alias, allowUnavailable: boolean): void {
    const accounts = this.data?.accounts.filter(row => row.host === host) ?? [];
    for (const account of accounts) select.append(this.option(JSON.stringify(account.account), this.accountLabel(account.account)));
    if (allowUnavailable && !accounts.some(row => row.account === selected)) {
      const missing = this.option(JSON.stringify(selected), this.ports.t('forgeConfig.unavailableSelection', {account: this.accountLabel(selected)}));
      missing.disabled = true; select.append(missing);
    }
  }
  private option(value: string, text: string): HTMLOptionElement {
    const option = this.make('option', '', text); option.value = value; return option;
  }
  private render(): void {
    const data = this.data;
    if (!data) return;
    this.clearEditor(); this.accountBody.replaceChildren(); this.projectBody.replaceChildren();
    this.add.disabled = this.pending || !data.hosts.length;
    for (const host of data.hosts) this.renderHost(host, data);
    if (!data.hosts.length) this.accountBody.append(this.note(this.ports.t('forgeRenew.empty')));
    for (const project of data.projects) this.renderProject(project, data);
    if (!data.projects.length) this.projectBody.append(this.note(this.ports.t('forgeConfig.noProjects')));
  }
  private renderHost(host: string, data: Configuration): void {
    const {t} = this.ports;
    const block = this.make('section', 'forge-host'); block.dataset.forgeHost = host;
    block.append(this.make('h5', '', host));
    const accounts = data.accounts.filter(row => row.host === host);
    const selected = data.defaults.get(host) ?? null;
    const select = this.make('select'); const focus = {action: 'default', key: host}; this.mark(select, focus);
    this.accountOptions(select, host, selected, true); select.value = JSON.stringify(selected);
    select.disabled = this.pending || !accounts.length;
    select.addEventListener('change', () => { if (this.usable()) void this.change('/accounts/default', {host, account: JSON.parse(select.value)}, focus); });
    const defaults = this.field(t('forgeConfig.hostDefault', {host}), select);
    defaults.classList.add('forge-default');
    block.append(defaults);
    if (!accounts.length) block.append(this.note(t('forgeConfig.noAccounts')));
    for (const account of accounts) block.append(this.renderAccount(account));
    this.accountBody.append(block);
  }
  private renderAccount(row: Account): HTMLElement {
    const {t} = this.ports, id = key(row.host, row.account);
    const block = this.make('section', 'forge-credential'); block.dataset.forgeAccount = id;
    const label = `${row.host} · ${this.accountLabel(row.account)}`;
    const summary = this.make('div', 'forge-row-summary');
    summary.append(this.make('h5', '', label));
    const metadata = row.gitlab;
    if (metadata) {
      const labelKey = !metadata.available ? 'forgeConfig.statusUnavailable' : metadata.active ? 'forgeConfig.active' : 'forgeConfig.inactive';
      summary.append(this.make('p', 'mute', t(labelKey)));
      if (metadata.available) {
        summary.append(this.make('p', 'mute', metadata.expiresAt ? t('forgeConfig.expiry', {date: metadata.expiresAt}) : t('forgeConfig.expiryUnknown')));
      }
    } else summary.append(this.make('p', 'mute', t('forgeConfig.configured')));
    block.append(summary);
    const policy = this.make('input'); policy.type = 'checkbox'; policy.checked = row.automaticWatch; policy.disabled = this.pending;
    const policyFocus = {action: 'policy', key: id}; this.mark(policy, policyFocus);
    policy.addEventListener('change', () => { if (this.usable()) void this.change('/accounts/policy', {host: row.host, account: row.account, automatic: policy.checked}, policyFocus); });
    policy.setAttribute('aria-label', t('forgeConfig.automaticForAccount', {account: label}));
    const policyField = this.make('label', 'forge-policy');
    policyField.append(policy, this.make('span', '', t('forgeConfig.automaticWatch')));
    block.append(policyField);
    const rotate = row.host === gitlab && metadata?.available === true && metadata.active && metadata.selfRotate;
    const supported = row.host === github || row.host === gitlab;
    const button = this.button(t(rotate ? 'forgeRenew.gitlabRotate' : 'forgeRenew.githubReplace'), {action: 'credential', key: id});
    button.dataset.forgeCredentialAction = id; button.dataset.forgeCredentialRevision = row.revision;
    button.setAttribute('aria-label', `${button.textContent} · ${label}`);
    const rejection = this.rejected.get(id), rejected = rejection?.revision === row.revision;
    const recovery = this.recovery.get(id);
    button.disabled = this.pending || !supported || !!recovery || rejected || row.host === gitlab && (!metadata?.available || !metadata.active);
    if (rotate) {
      block.classList.add('forge-credential-rotate');
      const warning = this.make('p', 'mute forge-rotate-warning', t('forgeRenew.gitlabWarning'));
      warning.id = `forge-rotate-warning-${this.data?.accounts.indexOf(row) ?? 0}`;
      button.setAttribute('aria-describedby', warning.id); block.append(warning);
    } else {
      button.setAttribute('aria-controls', this.form.id); button.setAttribute('aria-expanded', 'false');
    }
    block.append(button);
    if (metadata?.available && metadata.dueReminder && !metadata.selfRotate && metadata.active) {
      block.append(this.make('p', 'forge-expiry-warning forge-credential-note', t('forgeConfig.reminder', {threshold: t(`forgeConfig.threshold.${metadata.dueReminder}`)})));
    }
    button.addEventListener('click', () => {
      if (!this.usable() || button.disabled) return;
      if (rotate) { this.clearEditor(); void this.renew(row, '/credentials/renew'); }
      else this.edit({kind: 'replace', row, button});
    });
    const status = this.note(''); status.classList.add('forge-credential-note'); status.dataset.forgeCredentialStatus = id;
    const result = recovery ?? (rejected ? rejection.result : this.results.get(id));
    if (result) status.textContent = t(result);
    block.append(status); return block;
  }
  private renderProject(project: Project, data: Configuration): void {
    const {t} = this.ports, row = this.make('section', 'forge-project');
    const summary = this.make('div', 'forge-row-summary');
    summary.append(this.make('h5', '', project.title), this.make('p', 'mute', project.host));
    const selected = data.defaults.get(project.host) ?? null;
    const inherited = data.accounts.some(a => a.host === project.host && a.account === selected)
      ? this.accountLabel(selected) : t('forgeConfig.unavailableSelection', {account: this.accountLabel(selected)});
    const select = this.make('select'); const focus = {action: 'project', key: project.id}; this.mark(select, focus);
    select.append(this.option('inherit', t('forgeConfig.inherit', {account: inherited})));
    this.accountOptions(select, project.host, project.selection.mode === 'account' ? project.selection.account : selected, project.selection.mode === 'account');
    select.value = project.selection.mode === 'inherit' ? 'inherit' : JSON.stringify(project.selection.account);
    select.disabled = this.pending;
    select.addEventListener('change', () => {
      if (!this.usable()) return;
      const selection = select.value === 'inherit' ? {mode: 'inherit'} : {mode: 'account', account: JSON.parse(select.value)};
      void this.change('/projects/account', {project_id: project.id, host: project.host, selection}, focus);
    });
    select.setAttribute('aria-label', t('forgeConfig.projectAccount', {project: project.title}));
    row.append(summary, select); this.projectBody.append(row);
  }
  private clearEditor(): Editor | null {
    const target = this.editor; this.editor = null; this.token.value = ''; this.aliasInput.value = '';
    this.form.hidden = true; this.editorStatus.textContent = '';
    this.accounts.append(this.form); target?.button.setAttribute('aria-expanded', 'false');
    return target;
  }
  private edit(editor: Editor): void {
    const previous = this.clearEditor();
    if (previous?.button === editor.button) return;
    this.editor = editor;
    const add = editor.kind === 'add', host = add ? editor.host : editor.row.host;
    this.hostSelect.replaceChildren(...(this.data?.hosts ?? []).map(name => this.option(name, name)));
    this.hostSelect.value = host; this.hostField.hidden = !add; this.hostSelect.disabled = !add;
    this.aliasField.hidden = !add; this.aliasInput.disabled = !add;
    this.renderGuide(host, !add);
    editor.button.setAttribute('aria-controls', this.form.id); editor.button.setAttribute('aria-expanded', 'true');
    if (add) this.status.after(this.form); else editor.button.parentElement?.append(this.form);
    this.form.hidden = false;
    if (add) this.hostSelect.focus(); else (this.guide.querySelector('a') ?? this.token).focus();
  }
  private renderGuide(host: string, replace: boolean): void {
    const {t} = this.ports;
    this.guide.replaceChildren();
    if (host !== github && host !== gitlab) return;
    if (replace) this.guide.append(this.make('p', 'mute', t(host === github ? 'forgeRenew.githubHint' : 'forgeConfig.gitlabHint')));
    const link = this.make('a', 'btn ghost', t(host === github ? 'forgeRenew.githubCreate' : 'forgeWatch.createGitLabToken'));
    link.href = host === github ? githubTokenUrl
      : 'https://gitlab.com/-/user_settings/personal_access_tokens';
    link.target = '_blank'; link.rel = 'noopener noreferrer'; this.guide.append(link);
  }
  private async submit(): Promise<void> {
    const editor = this.editor, token = this.token.value.trim();
    if (!editor || !this.usable() || !token) return;
    if (editor.kind === 'add') {
      const host = this.hostSelect.value, account = this.aliasInput.value.trim() || null;
      if (!this.data?.hosts.includes(host) || !alias(account)) { this.editorStatus.textContent = this.ports.t('forgeRenew.invalid'); return; }
      this.clearEditor();
      await this.change('/accounts', {host, account, token}, {action: 'credential', key: key(host, account)}, 'forgeConfig.added');
    } else {
      const row = editor.row;
      this.clearEditor();
      await this.renew(row, row.host === github ? '/credentials/renew' : '/credentials/replace', token);
    }
  }
  private async send(route: string, payload: object): Promise<{ok: boolean; error?: string}> {
    const response = await this.ports.request(path + route, {method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
    const data = record(await response.json().catch(() => null));
    return {ok: response.ok && data.ok === true, ...(typeof data.error === 'string' ? {error: data.error} : {})};
  }
  private begin(message: string): void {
    this.pending = true; this.status.textContent = this.ports.t(message); this.render();
  }
  private async change(route: string, payload: object, focus: Focus, success = 'forgeConfig.saved'): Promise<void> {
    const generation = this.generation;
    this.begin('forgeConfig.saving');
    let result = 'forgeConfig.saveFailed';
    try {
      const reply = await this.send(route, payload);
      if (reply.ok) result = success;
      else if (reply.error && Object.hasOwn(errors, reply.error)) result = errors[reply.error]!;
    } catch { /* Refresh the configuration even when the write's outcome is uncertain. */ }
    this.pending = false;
    if (this.active && this.ports.allowed()) await this.load(generation === this.generation ? result : undefined, focus);
  }
  private async renew(row: Account, route: string, token?: string): Promise<void> {
    const generation = this.generation, id = key(row.host, row.account);
    this.begin('forgeRenew.saving');
    const rotate = row.host === gitlab && token === undefined;
    const fallback = rotate ? 'forgeRenew.gitlabRecovery' : 'forgeRenew.saveFailed';
    let result = fallback;
    try {
      const payload = {host: row.host, ...(row.account === null ? {} : {account: row.account}), revision: row.revision, ...(token === undefined ? {} : {token})};
      const reply = await this.send(route, payload);
      if (reply.ok) result = 'forgeRenew.saved';
      else if (reply.error === 'credential_durability_unknown') result = rotate ? 'forgeRenew.gitlabDurability' : 'forgeRenew.githubDurability';
      else if (reply.error && Object.hasOwn(errors, reply.error) && !reply.error.startsWith(row.host === github ? 'gitlab_' : 'github_')) result = errors[reply.error]!;
    } catch { /* A rotation can have succeeded before its response was lost. */ }
    if (result === 'forgeRenew.changed' || result === 'forgeRenew.githubDurability') this.rejected.set(id, {revision: row.revision, result});
    if (['forgeRenew.gitlabRecovery', 'forgeRenew.gitlabDurability', 'forgeRenew.gitlabMarkerCleanup'].includes(result)) this.recovery.set(id, result);
    this.pending = false;
    if (!this.active || !this.ports.allowed()) return;
    const focus = {action: 'credential', key: id};
    if (result === 'forgeRenew.saved' || result === 'forgeConfig.gitlabRotationRequired')
      await this.load(generation === this.generation ? result : undefined, focus);
    else {
      const current = this.data?.accounts.find(account => key(account.host, account.account) === id);
      if (current && current.revision !== row.revision) this.rejected.delete(id);
      if (generation === this.generation) this.results.set(id, result);
      this.status.textContent = ''; this.render(); this.restore(focus);
    }
  }
}
