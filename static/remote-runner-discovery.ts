// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {runnerRegistrationKey} from './multi-runner-listing.ts';
import type {ExactRunnerSession} from './runner-output-source.ts';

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

export type RemoteDiscoveryTranslate = (key: string, params?: Record<string, unknown>) => string;
export type RemoteRunnerSelection = (runner: RemoteRegistration, signal: AbortSignal) =>
  Promise<'accepted' | 'refused' | 'unavailable' | 'unpaired'>;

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
  const filterLabel = doc.createElement('label');
  filterLabel.className = 'account-runner-filter';
  filterLabel.hidden = true;
  const filterText = doc.createElement('span');
  const filter = doc.createElement('select');
  filter.append(doc.createElement('option'));
  filterLabel.append(filterText, filter);
  const refresh = doc.createElement('button');
  refresh.type = 'button'; refresh.className = 'btn';
  refresh.setAttribute('data-i18n', 'account.runnerRefresh');
  refresh.textContent = '';
  const cancelFollow = doc.createElement('button');
  cancelFollow.type = 'button'; cancelFollow.className = 'btn'; cancelFollow.hidden = true;
  cancelFollow.setAttribute('data-runner-cancel-follow', '');
  host.replaceChildren(status, filterLabel, list, cancelFollow, refresh);
  host.hidden = true;
  let signedIn = false;
  let selection: RemoteRunnerSelection | null = null;
  let selectionAbort: AbortController | null = null;
  let pendingRunner: RemoteRegistration | null = null;
  let connectedRunner: RemoteRegistration | null = null;
  let connectedAttempt: AbortSignal | null = null;
  let active: AbortController | null = null;
  let generation = 0;
  let statusKey = '';
  let cancelSessionChoice: (() => void) | null = null;
  cancelFollow.textContent = t('account.runnerCancelFollow');
  cancelFollow.addEventListener('click', () => {
    const pending = selectionAbort;
    if (!pending) return;
    selectionAbort = null;
    pendingRunner = null;
    pending.abort();
    cancelFollow.hidden = true;
    show('account.runnerFollowCancelled');
    list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]').forEach(button => { button.disabled = false; });
  });
  const show = (key: string) => { statusKey = key; status.textContent = t(key); };
  const filterRows = () => {
    for (const item of list.querySelectorAll<HTMLLIElement>('li[data-runner-id]'))
      item.hidden = filter.value !== '' && item.dataset.runnerId !== filter.value;
  };
  filter.addEventListener('change', filterRows);
  async function choose(runner: RemoteRegistration) {
    if (!signedIn || !selection || selectionAbort) return;
    const controller = new AbortController(); selectionAbort = controller;
    pendingRunner = runner;
    const current = generation;
    const buttons = [...list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]')];
    buttons.forEach(button => { button.disabled = true; });
    show('account.runnerSelecting');
    let onAbort: (() => void) | null = null;
    let accepted = false;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        controller.signal.addEventListener('abort', onAbort, {once: true});
      });
      const result = await Promise.race([selection(runner, controller.signal), aborted]);
      if (current === generation && signedIn && !controller.signal.aborted && selectionAbort === controller)
        show(result === 'accepted' ? 'account.runnerRequestSent' :
          result === 'refused' ? 'account.runnerSelectionRefused' :
          result === 'unpaired' ? 'account.runnerFollowUnavailable' : 'account.runnerSelectionUnavailable');
      accepted = result === 'accepted';
      if (accepted && selectionAbort === controller) cancelFollow.hidden = false;
    } catch {
      if (current === generation && signedIn && !controller.signal.aborted)
        show('account.runnerSelectionUnavailable');
    } finally {
      clearTimeout(timeout);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      if (selectionAbort === controller && !accepted) { selectionAbort = null; pendingRunner = null; }
      if (current === generation && signedIn) {
        if (controller.signal.aborted && statusKey !== 'account.runnerFollowCancelled') show('account.runnerSelectionUnavailable');
        if (!accepted || controller.signal.aborted) buttons.forEach(button => { button.disabled = false; });
      }
    }
  }
  async function load() {
    if (!signedIn) return;
    active?.abort();
    selectionAbort?.abort(); selectionAbort = null; pendingRunner = null; cancelFollow.hidden = true;
    const controller = new AbortController(); active = controller;
    const current = ++generation;
    refresh.disabled = true;
    const previousFilter = filter.value;
    filterLabel.hidden = true;
    list.replaceChildren(); show('account.runnerLoading');
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const result = await discoverRemoteRegistrations(controller.signal, read);
      if (current !== generation) return;
      if (controller.signal.aborted) { show('account.runnerUnavailable'); return; }
      if (result.kind === 'ready') {
        const runnerIds = [...new Set(result.registrations.map(runner => runner.runnerId))].sort();
        const registrationsPerRunner = new Map<string, number>();
        for (const runner of result.registrations)
          registrationsPerRunner.set(runner.runnerId, (registrationsPerRunner.get(runner.runnerId) ?? 0) + 1);
        filter.replaceChildren();
        const all = doc.createElement('option'); all.value = ''; all.textContent = t('account.runnerAll');
        filter.append(all);
        if (runnerIds.length > 1) for (const runnerId of runnerIds) {
          const option = doc.createElement('option'); option.value = runnerId; option.textContent = runnerId;
          filter.append(option);
        }
        filter.value = runnerIds.includes(previousFilter) ? previousFilter : '';
        filterLabel.hidden = runnerIds.length < 2;
        for (const runner of result.registrations) {
          const item = doc.createElement('li');
          item.dataset.runnerId = runner.runnerId;
          item.dataset.runnerSource = runnerRegistrationKey(runner);
          const label = doc.createElement('span');
          label.textContent = runner.runnerId;
          if ((registrationsPerRunner.get(runner.runnerId) ?? 0) > 1) {
            const registration = doc.createElement('small');
            registration.className = 'account-runner-registration';
            registration.textContent = runner.registrationId;
            label.append(registration);
          }
          item.append(label);
          if (selection) {
            const button = doc.createElement('button'); button.type = 'button'; button.className = 'btn';
            button.dataset.runnerSelect = runner.registrationId;
            button.dataset.runnerId = runner.runnerId;
            button.textContent = t('account.runnerSelect');
            button.setAttribute('aria-label', `${t('account.runnerSelect')} ${runner.runnerId}` +
              ((registrationsPerRunner.get(runner.runnerId) ?? 0) > 1 ? ` ${runner.registrationId}` : ''));
            button.addEventListener('click', () => { void choose(runner); });
            item.append(button);
          }
          list.append(item);
        }
        filterRows();
        show(result.registrations.length ? 'account.runnerRegistered' : 'account.runnerEmpty');
      } else show(result.kind === 'unauthorized' ? 'account.runnerExpired' : 'account.runnerUnavailable');
    } finally {
      clearTimeout(timeout);
      if (current === generation) { active = null; refresh.disabled = false; }
    }
  }
  function selectRunnerSession(runner: RemoteRegistration, sessions: readonly ExactRunnerSession[], signal: AbortSignal) {
    cancelSessionChoice?.();
    if (!signedIn || signal.aborted || sessions.length > 256) return Promise.resolve(null);
    const dialog = doc.createElement('dialog');
    dialog.className = 'account-runner-session-dialog';
    const heading = doc.createElement('h2');
    heading.textContent = t('account.runnerSessionTitle');
    const source = doc.createElement('p');
    source.textContent = t('account.runnerSessionSource', {runner: runner.runnerId,
      registration: runner.registrationId});
    const list = doc.createElement('ul');
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = 'btn';
    cancel.textContent = t('account.runnerSessionCancel');
    let finish: (value: ExactRunnerSession | null) => void = () => {};
    if (!sessions.length) {
      const empty = doc.createElement('p'); empty.textContent = t('account.runnerSessionEmpty');
      dialog.append(heading, source, empty, cancel);
    } else {
      for (const session of sessions) {
        const item = doc.createElement('li');
        const button = doc.createElement('button'); button.type = 'button'; button.className = 'btn';
        button.textContent = session.name;
        const created = doc.createElement('small');
        created.className = 'account-runner-session-created';
        const createdLabel = `${new Date(session.created * 1000).toLocaleString()} (${session.created})`;
        created.textContent = t('account.runnerSessionCreated', {created: createdLabel});
        button.setAttribute('aria-label', t('account.runnerSessionSelect',
          {runner: runner.runnerId, registration: runner.registrationId, session: session.name, created: createdLabel}));
        button.append(doc.createElement('br'), created);
        button.addEventListener('click', () => finish({name: session.name, created: session.created}));
        item.append(button); list.append(item);
      }
      dialog.append(heading, source, list, cancel);
    }
    host.append(dialog);
    return new Promise<ExactRunnerSession | null>(resolve => {
      let settled = false;
      finish = (value: ExactRunnerSession | null) => {
        if (settled) return;
        settled = true; signal.removeEventListener('abort', onAbort);
        dialog.removeEventListener('close', onClose);
        if (dialog.open) dialog.close();
        dialog.remove();
        if (cancelSessionChoice === cancelChoice) cancelSessionChoice = null;
        resolve(value);
      };
      const onClose = () => finish(null);
      const onAbort = () => finish(null);
      const cancelChoice = () => finish(null);
      cancelSessionChoice = cancelChoice;
      cancel.addEventListener('click', cancelChoice);
      dialog.addEventListener('close', onClose);
      signal.addEventListener('abort', onAbort, {once: true});
      try { dialog.showModal(); }
      catch { finish(null); }
    });
  }
  refresh.addEventListener('click', () => { void load(); });
  return {
    followState(runner: RemoteRegistration, state: 'connected' | 'failed', attempt?: AbortSignal) {
      if (!signedIn || !runner) return;
      const sameRunner = (other: RemoteRegistration) =>
        runner.registrationId === other.registrationId && runner.runnerId === other.runnerId;
      const pendingAttempt = selectionAbort?.signal;
      if (attempt && attempt !== pendingAttempt && attempt !== connectedAttempt) return;
      if (state === 'failed' && connectedRunner && sameRunner(connectedRunner) &&
          (attempt === connectedAttempt || (!attempt && !selectionAbort))) {
        connectedRunner = null;
        connectedAttempt = null;
        // The established connection can close while its replacement is still pending.
        if (!selectionAbort) show('account.runnerFollowFailed');
        return;
      }
      if (!selectionAbort || !pendingRunner || !sameRunner(pendingRunner) ||
          (attempt && attempt !== pendingAttempt)) return;
      selectionAbort = null; pendingRunner = null; cancelFollow.hidden = true;
      if (state === 'connected') { connectedRunner = runner; connectedAttempt = attempt ?? pendingAttempt ?? null; }
      show(state === 'connected' ? 'account.runnerConnected' : 'account.runnerFollowFailed');
      list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]').forEach(button => { button.disabled = false; });
    },
    signedIn(select?: RemoteRunnerSelection) {
      this.signedOut();
      signedIn = true; selection = select ?? null;
      // The panel may have mounted before the language catalog finished loading.
      this.retranslate();
      host.hidden = false; void load();
    },
    signedOut() {
      cancelSessionChoice?.(); cancelSessionChoice = null;
      connectedRunner = null; connectedAttempt = null;
      ++generation; active?.abort(); active = null; selectionAbort?.abort(); selectionAbort = null;
      pendingRunner = null;
      signedIn = false; selection = null;
      cancelFollow.hidden = true;
      list.replaceChildren(); filter.value = ''; filterLabel.hidden = true;
      statusKey = ''; status.textContent = ''; refresh.disabled = false; host.hidden = true;
    },
    retranslate() {
      if (!signedIn) return;
      refresh.textContent = t('account.runnerRefresh');
      cancelFollow.textContent = t('account.runnerCancelFollow');
      filterText.textContent = t('account.runnerFilter');
      filter.options[0]!.textContent = t('account.runnerAll');
      if (statusKey) status.textContent = t(statusKey);
      const buttons = [...list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]')];
      const counts = new Map<string, number>();
      for (const button of buttons)
        counts.set(button.dataset.runnerId!, (counts.get(button.dataset.runnerId!) ?? 0) + 1);
      for (const button of buttons) {
        button.textContent = t('account.runnerSelect');
        button.setAttribute('aria-label', `${t('account.runnerSelect')} ${button.dataset.runnerId}` +
          ((counts.get(button.dataset.runnerId!) ?? 0) > 1 ? ` ${button.dataset.runnerSelect}` : ''));
      }
      const dialogHeading = host.querySelector<HTMLHeadingElement>('.account-runner-session-dialog h2');
      if (dialogHeading) dialogHeading.textContent = t('account.runnerSessionTitle');
    },
    selectRunnerSession,
    dispose() { this.signedOut(); refresh.remove(); },
  };
}
