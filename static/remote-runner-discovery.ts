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

/** The account host owns authentication and the request; this view only reads its response. */
export async function discoverRemoteRegistrations(
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<Response>,
): Promise<RemoteDiscoveryResult> {
  let onAbort: (() => void) | null = null;
  try {
    if (signal.aborted) return {kind: 'unavailable'};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, {once: true});
    });
    const response = await Promise.race([read(signal), aborted]);
    if (response.status === 401 || response.status === 403) return {kind: 'unauthorized'};
    if (!response.ok) return {kind: 'unavailable'};
    const registrations = parseRemoteRegistrations(await Promise.race([response.json(), aborted]));
    return registrations ? {kind: 'ready', registrations} : {kind: 'unavailable'};
  } catch {
    return {kind: 'unavailable'};
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export type RemoteDiscoveryTranslate = (key: string) => string;
export type RemoteRunnerSelection = (runner: RemoteRegistration, signal: AbortSignal) =>
  Promise<'accepted' | 'refused'>;

/** A deliberately modest view: registration does not imply a live or paired runner. */
export function mountRemoteRunnerDiscovery(
  host: HTMLElement,
  t: RemoteDiscoveryTranslate,
  read: (signal: AbortSignal) => Promise<Response>,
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
  let signedIn = false;
  let selection: RemoteRunnerSelection | null = null;
  let selectionAbort: AbortController | null = null;
  let active: AbortController | null = null;
  let generation = 0;
  let statusKey = '';
  const show = (key: string) => { statusKey = key; status.textContent = t(key); };
  async function choose(runner: RemoteRegistration) {
    if (!signedIn || !selection || selectionAbort) return;
    const controller = new AbortController(); selectionAbort = controller;
    const current = generation;
    const buttons = [...list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]')];
    buttons.forEach(button => { button.disabled = true; });
    show('account.runnerSelecting');
    let onAbort: (() => void) | null = null;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        controller.signal.addEventListener('abort', onAbort, {once: true});
      });
      const result = await Promise.race([selection(runner, controller.signal), aborted]);
      if (current === generation && signedIn && !controller.signal.aborted)
        show(result === 'accepted' ? 'account.runnerRequestSent' :
          result === 'refused' ? 'account.runnerSelectionRefused' : 'account.runnerSelectionUnavailable');
    } catch {
      if (current === generation && signedIn && !controller.signal.aborted)
        show('account.runnerSelectionUnavailable');
    } finally {
      clearTimeout(timeout);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      if (selectionAbort === controller) selectionAbort = null;
      if (current === generation && signedIn) {
        if (controller.signal.aborted) show('account.runnerSelectionUnavailable');
        if (statusKey !== 'account.runnerRequestSent') buttons.forEach(button => { button.disabled = false; });
      }
    }
  }
  async function load() {
    if (!signedIn) return;
    active?.abort();
    selectionAbort?.abort(); selectionAbort = null;
    const controller = new AbortController(); active = controller;
    const current = ++generation;
    refresh.disabled = true;
    list.replaceChildren(); show('account.runnerLoading');
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const result = await discoverRemoteRegistrations(controller.signal, read);
      if (current !== generation) return;
      if (controller.signal.aborted) { show('account.runnerUnavailable'); return; }
      if (result.kind === 'ready') {
        for (const runner of result.registrations) {
          const item = doc.createElement('li');
          const label = doc.createElement('span'); label.textContent = runner.runnerId; item.append(label);
          if (selection) {
            const button = doc.createElement('button'); button.type = 'button'; button.className = 'btn';
            button.dataset.runnerSelect = runner.registrationId;
            button.dataset.runnerId = runner.runnerId;
            button.textContent = t('account.runnerSelect');
            button.setAttribute('aria-label', `${t('account.runnerSelect')} ${runner.runnerId}`);
            button.addEventListener('click', () => { void choose(runner); });
            item.append(button);
          }
          list.append(item);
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
    signedIn(select?: RemoteRunnerSelection) {
      this.signedOut();
      signedIn = true; selection = select ?? null;
      refresh.textContent = t('account.runnerRefresh'); host.hidden = false; void load();
    },
    signedOut() {
      ++generation; active?.abort(); active = null; selectionAbort?.abort(); selectionAbort = null;
      signedIn = false; selection = null;
      list.replaceChildren(); statusKey = ''; status.textContent = ''; refresh.disabled = false; host.hidden = true;
    },
    retranslate() {
      if (!signedIn) return;
      refresh.textContent = t('account.runnerRefresh');
      if (statusKey) status.textContent = t(statusKey);
      for (const button of list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]')) {
        button.textContent = t('account.runnerSelect');
        button.setAttribute('aria-label', `${t('account.runnerSelect')} ${button.dataset.runnerId}`);
      }
    },
    dispose() { this.signedOut(); refresh.remove(); },
  };
}
