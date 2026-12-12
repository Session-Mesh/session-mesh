// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

export type RemoteRegistration = Readonly<{registrationId: string; runnerId: string}>;
export type RemoteDiscoveryResult =
  | Readonly<{kind: 'ready'; registrations: readonly RemoteRegistration[]}>
  | Readonly<{kind: 'unauthorized' | 'unavailable'}>;

const printableId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);

/** Registrations are identities, not presence or authority to open a terminal. */
export function parseRemoteRegistrations(value: unknown): readonly RemoteRegistration[] | null {
  if (!Array.isArray(value) || value.length > 1000) return null;
  const seen = new Set<string>();
  const registrations: RemoteRegistration[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;
    if (!printableId(row.registration_id) || !printableId(row.runner_id) || seen.has(row.registration_id)) return null;
    seen.add(row.registration_id);
    registrations.push({registrationId: row.registration_id, runnerId: row.runner_id});
  }
  return registrations;
}

/** Read the authenticated service's existing discovery route. Never infer online state. */
export async function discoverRemoteRegistrations(
  csrf: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<RemoteDiscoveryResult> {
  if (!printableId(csrf)) return {kind: 'unauthorized'};
  try {
    const response = await request('/discovery', {method: 'POST', credentials: 'same-origin', cache: 'no-store',
      redirect: 'error', headers: {'X-ID-CSRF': csrf}, signal});
    if (response.status === 401 || response.status === 403) return {kind: 'unauthorized'};
    if (!response.ok) return {kind: 'unavailable'};
    const registrations = parseRemoteRegistrations(await response.json());
    return registrations ? {kind: 'ready', registrations} : {kind: 'unavailable'};
  } catch {
    return {kind: 'unavailable'};
  }
}

export type RemoteDiscoveryTranslate = (key: string) => string;

/** A deliberately modest view: registration does not imply a live or paired runner. */
export function mountRemoteRunnerDiscovery(
  host: HTMLElement,
  t: RemoteDiscoveryTranslate,
  request: typeof fetch = fetch,
  timeoutMs = 10_000,
) {
  const doc = host.ownerDocument;
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const list = doc.createElement('ul');
  const refresh = doc.createElement('button');
  refresh.type = 'button'; refresh.className = 'btn';
  refresh.setAttribute('data-i18n', 'account.runnerRefresh');
  refresh.textContent = '';
  host.replaceChildren(status, list, refresh);
  host.hidden = true;
  let csrf: string | null = null;
  let active: AbortController | null = null;
  let generation = 0;
  let statusKey = '';
  const show = (key: string) => { statusKey = key; status.textContent = t(key); };
  async function load() {
    if (!csrf) return;
    active?.abort();
    const controller = new AbortController(); active = controller;
    const current = ++generation;
    refresh.disabled = true;
    list.replaceChildren(); show('account.runnerLoading');
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const result = await discoverRemoteRegistrations(csrf, controller.signal, request);
      if (current !== generation) return;
      if (controller.signal.aborted) { show('account.runnerUnavailable'); return; }
      if (result.kind === 'ready') {
        for (const runner of result.registrations) {
          const item = doc.createElement('li'); item.textContent = runner.runnerId; list.append(item);
        }
        show(result.registrations.length ? 'account.runnerRegistered' : 'account.runnerEmpty');
      } else show(result.kind === 'unauthorized' ? 'account.runnerExpired' : 'account.runnerUnavailable');
    } finally {
      clearTimeout(timeout);
      if (current === generation) { active = null; refresh.disabled = false; }
    }
  }
  refresh.addEventListener('click', () => { void load(); });
  return {
    signedIn(value: string) {
      if (!printableId(value)) { this.signedOut(); return false; }
      csrf = value; refresh.textContent = t('account.runnerRefresh'); host.hidden = false; void load();
      return true;
    },
    signedOut() {
      ++generation; active?.abort(); active = null; csrf = null;
      list.replaceChildren(); statusKey = ''; status.textContent = ''; refresh.disabled = false; host.hidden = true;
    },
    retranslate() {
      if (!csrf) return;
      refresh.textContent = t('account.runnerRefresh');
      if (statusKey) status.textContent = t(statusKey);
    },
    dispose() { this.signedOut(); refresh.remove(); },
  };
}
