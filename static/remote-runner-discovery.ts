// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {whenOnline} from './runner-connectivity.ts';
import {sessionTitle, sessionLocation, sessionSearch} from './client-presentation.ts';
import {compareSessionOrder} from './sessions-contract.ts';
import type {createAttachmentAttempt} from './public-account-bearer.ts';
import {observeAttachment} from './runner-attachment-status.ts';
import {runnerRegistrationKey} from './multi-runner-listing.ts';
import type {ExactRunnerSession} from './runner-output-source.ts';

type VisibleAttachment = Exclude<Awaited<ReturnType<typeof observeAttachment>>['kind'], 'stale'>;
const attachmentLabels: {[K in VisibleAttachment]: `account.attachment.${K}`} = {
  pending_local_confirmation: 'account.attachment.pending_local_confirmation',
  checking: 'account.attachment.checking',
  expired: 'account.attachment.expired',
  refused: 'account.attachment.refused',
  unavailable: 'account.attachment.unavailable',
  unauthorized: 'account.attachment.unauthorized',
  inventory_pending: 'account.attachment.inventory_pending',
  registered: 'account.attachment.registered',
};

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
export type RemoteRunnerSelection = ((runner: RemoteRegistration, signal: AbortSignal, automatic?: boolean) =>
  Promise<'accepted' | 'pending' | 'refused' | 'unavailable' | 'unpaired'>) & {
    /** True only after a verified inventory was released before UI startup. */
    resumeRegistration?: (rows: readonly RemoteRegistration[]) => Promise<RemoteRegistration | undefined>;
    beginSwitch?: (signal: AbortSignal, target?: ExactRunnerSession, recoveryDelay?: number) => boolean;
    canResumeSwitch?: () => boolean | 'redirecting';
    canRetry?: (signal: AbortSignal) => boolean;
    /** Optional trusted adapter evidence that its one-shot record was consumed. */
    wasClaimed?: (signal: AbortSignal) => boolean;
  };

/** A deliberately modest view: registration does not imply a live or paired runner. */
export function mountRemoteRunnerDiscovery(
  host: HTMLElement,
  t: RemoteDiscoveryTranslate,
  read: (signal: AbortSignal) => Promise<Response>,
  timeoutMs = 10_000,
  selectionTimeoutMs = timeoutMs,
  sidebar?: {show(): void; recover?(): void; finished(selected: boolean): void;
    refresh?(): Promise<unknown>; open?(target: ExactRunnerSession): boolean},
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
  const notice = doc.createElement('p');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  let attachment: {requestId: string; read: Parameters<typeof observeAttachment>[2]} | null = null;
  let noticeKey = '';
  function showAttachment(key: string) {
    noticeKey = key;
    notice.hidden = !key;
    notice.textContent = key ? t(key) : '';
  }
  const add = doc.createElement('button');
  add.type = 'button'; add.className = 'btn'; add.hidden = true;
  const transfer = doc.createElement('label');
  transfer.hidden = true;
  const instructions = doc.createElement('span');
  const offer = doc.createElement('textarea');
  offer.readOnly = true; offer.rows = 4; offer.spellcheck = false;
  offer.addEventListener('focus', () => offer.select());
  transfer.append(instructions, offer);
  let attempt: ReturnType<typeof createAttachmentAttempt> | undefined;
  let attemptController: AbortController | null = null;
  const proofPanel = doc.createElement('div');
  proofPanel.hidden = true;
  const proofLabel = doc.createElement('label');
  const prompt = doc.createElement('span');
  const proof = doc.createElement('textarea');
  proof.rows = 3; proof.maxLength = 1024; proof.spellcheck = false;
  proof.autocomplete = 'off';
  proofLabel.append(prompt, proof);
  const pin = doc.createElement('code');
  pin.style.overflowWrap = 'anywhere';
  const verify = doc.createElement('button');
  verify.type = 'button'; verify.className = 'btn';
  proofPanel.append(proofLabel, pin, verify);
  let confirmationAttempted = false;
  let observation = 0;
  let proofKey = 'account.attachment.verify';
  function clearProof() {
    transfer.hidden = true; offer.value = '';
    transfer.remove(); proofPanel.remove();
    proofPanel.hidden = true; proof.value = ''; pin.textContent = '';
    proofLabel.hidden = false; verify.disabled = false;
    proofKey = 'account.attachment.verify';
  }
  verify.addEventListener('click', async () => {
    if (!attempt || !attemptController || verify.disabled || refresh.disabled || proofPanel.hidden) return;
    ++observation;
    const signal = attemptController.signal;
    const compared = pin.textContent;
    verify.disabled = true; refresh.disabled = true;
    try {
      if (!compared) {
        const fingerprint = await attempt.relay(attempt.awaitingReceipt() ? null : proof.value, signal);
        if (signal.aborted) return;
        proof.value = ''; proofLabel.hidden = true;
        pin.textContent = fingerprint;
        proofKey = 'account.attachment.confirm';
        verify.textContent = t(proofKey);
        showAttachment('account.attachment.compare');
      } else {
        confirmationAttempted = true;
        await attempt.confirm(compared, signal);
      }
    } catch {
      if (signal.aborted) return;
      if (attempt.awaitingReceipt()) {
        proof.value = ''; proofLabel.hidden = true;
        proofKey = 'account.attachment.receipt';
        verify.textContent = t(proofKey);
      }
      showAttachment('account.attachment.unavailable');
    } finally {
      if (!signal.aborted) {
        refresh.disabled = false;
        if (!compared) verify.disabled = false;
        else { clearProof(); void load(true); }
      }
    }
  });
  const bindingPanel = doc.createElement('div');
  const bindingLabel = doc.createElement('label');
  const bindingText = doc.createElement('span');
  const descriptor = doc.createElement('textarea');
  descriptor.maxLength = 1024; descriptor.rows = 3;
  descriptor.autocomplete = 'off'; descriptor.spellcheck = false;
  const bindingPin = doc.createElement('code');
  const bindingButton = doc.createElement('button');
  bindingButton.type = 'button'; bindingButton.className = 'btn';
  const bindingStatus = doc.createElement('p');
  bindingStatus.setAttribute('role', 'status');
  bindingLabel.append(bindingText, descriptor);
  bindingPanel.append(bindingLabel, bindingPin, bindingButton, bindingStatus);
  let choice: ReturnType<NonNullable<typeof attempt>['prepareBinding']> | undefined;
  let checkingBinding = false;
  let bindingKey = '';
  function renderBinding(key: string) {
    bindingKey = key;
    bindingStatus.textContent = key ? t(key) : '';
    bindingText.textContent = t('account.binding.prompt');
    bindingButton.textContent = t(checkingBinding ? 'account.binding.receipt' : choice ? 'account.binding.publish' : 'account.binding.check');
  }
  function resetBinding() {
    bindingPanel.remove(); descriptor.value = ''; bindingPin.textContent = '';
    bindingLabel.hidden = false; bindingButton.hidden = false; bindingButton.disabled = false;
    choice = undefined; checkingBinding = false; bindingKey = ''; bindingStatus.textContent = '';
  }
  bindingButton.addEventListener('click', async () => {
    if (!attempt || !attemptController || bindingButton.disabled || !bindingPanel.isConnected) return;
    const signal = attemptController.signal;
    if (!choice) {
      try {
        choice = attempt.prepareBinding(descriptor.value);
        bindingPin.textContent = choice.fingerprint;
        descriptor.value = ''; bindingLabel.hidden = true;
        renderBinding('account.attachment.compare');
      } catch { renderBinding('account.binding.invalid'); }
      return;
    }
    bindingButton.disabled = true;
    const selected = choice;
    renderBinding('account.attachment.loading');
    try {
      if (checkingBinding) await selected.check(signal);
      else await selected.publish(bindingPin.textContent, signal);
      if (signal.aborted) return;
      bindingButton.hidden = true; choice = undefined;
      bindingPin.textContent = '';
      renderBinding('account.binding.done');
    } catch {
      if (signal.aborted) return;
      checkingBinding = true; bindingButton.disabled = false;
      renderBinding('account.binding.uncertain');
    }
  });
  let addKey = 'account.attachment.add';
  add.addEventListener('click', async () => {
    if (!signedIn || !attempt || add.disabled || refresh.disabled || reloadRequired) return;
    const source = attempt;
    const controller = new AbortController();
    attemptController = controller;
    add.disabled = true; refresh.disabled = true;
    showAttachment('account.attachment.loading');
    try {
      const requestId = await source.begin(controller.signal);
      if (controller.signal.aborted) return;
      attachment = {requestId, read: source.read};
      const value = await source.offer(controller.signal);
      if (controller.signal.aborted) return;
      host.append(transfer, proofPanel);
      offer.value = value;
      transfer.hidden = false; proofPanel.hidden = false;
      add.hidden = true;
      showAttachment('account.attachment.pending_local_confirmation');
      offer.focus();
    } catch {
      if (controller.signal.aborted) return;
      addKey = 'account.attachment.resume';
      add.textContent = t(addKey);
      add.disabled = false;
      showAttachment('account.attachment.unavailable');
    } finally {
      if (!controller.signal.aborted) refresh.disabled = false;
    }
  });
  host.replaceChildren(status, notice, filterLabel, list, cancelFollow, refresh, add);
  host.hidden = true;
  let signedIn = false;
  let selection: RemoteRunnerSelection | null = null;
  let selectionAbort: AbortController | null = null;
  let selectionResolved = false;
  let earlyFollowState: 'connected' | 'failed' | null = null;
  let pendingRunner: RemoteRegistration | null = null;
  let connectedRunner: RemoteRegistration | null = null;
  let switchTarget: {owner: AbortSignal; session: ExactRunnerSession} | null = null;
  let connectedSignal: AbortSignal | null = null;
  let resumeCurrent: ((attempt: AbortSignal) => void) | null = null;
  let lastRecovery = -Infinity;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryOnline: AbortController | undefined;
  const cancelRecovery = () => {
    clearTimeout(recoveryTimer); recoveryTimer = undefined;
    recoveryOnline?.abort(); recoveryOnline = undefined;
  };
  let selectionSerial = 0;
  const pendingSelections = new Map<string, 'pending' | 'uncertain'>();
  let active: AbortController | null = null;
  let generation = 0;
  let statusKey = '';
  let followStatus: 'account.runnerConnected' | 'account.runnerFollowFailed' | null = null;
  let reloadRequired = false;
  let cancelSessionChoice: (() => void) | null = null;
  let terminalReady: ((signal: AbortSignal) => void) | null = null;
  let refreshMenu: (() => void) | null = null;
  const syncSelectionButtons = () => {
    list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]').forEach(button => {
      button.disabled = reloadRequired || !!selectionAbort || pendingSelections.has(runnerRegistrationKey({registrationId: button.dataset.runnerSelect!,
        runnerId: button.dataset.runnerId!}));
    });
  };
  cancelFollow.textContent = t('account.runnerCancelFollow');
  cancelFollow.addEventListener('click', () => {
    const pending = selectionAbort;
    if (!pending) return;
    if (pendingRunner) pendingSelections.delete(runnerRegistrationKey(pendingRunner));
    selectionAbort = null;
    selectionResolved = false;
    earlyFollowState = null;
    pendingRunner = null;
    pending.abort();
    cancelSessionChoice?.();
    sidebar?.recover?.();
    cancelFollow.hidden = true;
    show('account.runnerFollowCancelled');
    syncSelectionButtons();
  });
  const show = (key: string) => {
    statusKey = reloadRequired ? 'account.remoteRetryRequired' : key;
    status.textContent = t(statusKey);
  };
  const filterRows = () => {
    for (const item of list.querySelectorAll<HTMLLIElement>('li[data-runner-id]'))
      item.hidden = filter.value !== '' && item.dataset.runnerId !== filter.value;
  };
  filter.addEventListener('change', filterRows);
  async function choose(runner: RemoteRegistration, target?: ExactRunnerSession, automatic = false) {
    const runnerKey = runnerRegistrationKey(runner);
    if (!signedIn || !selection || reloadRequired || selectionAbort || pendingSelections.has(runnerKey)) return;
    // Reserve before the connector can issue a one-shot POST. An abort or lost
    // response cannot prove that the coordinator did not accept the request.
    cancelRecovery();
    selectionSerial++;
    pendingSelections.set(runnerKey, 'uncertain');
    const controller = new AbortController(); selectionAbort = controller;
    switchTarget = target ? {owner: controller.signal, session: target} : null;
    followStatus = null;
    selectionResolved = false;
    earlyFollowState = null;
    pendingRunner = runner;
    const current = generation;
    const buttons = [...list.querySelectorAll<HTMLButtonElement>('button[data-runner-select]')];
    buttons.forEach(button => { button.disabled = true; });
    show('account.runnerSelecting');
    let onAbort: (() => void) | null = null;
    let accepted = false;
    let unclaimed = false;
    const timeout = setTimeout(() => controller.abort(), selectionTimeoutMs);
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        controller.signal.addEventListener('abort', onAbort, {once: true});
      });
      const result = await Promise.race([selection(runner, controller.signal, automatic), aborted]);
      if (current === generation && signedIn && !controller.signal.aborted && selectionAbort === controller) {
        if (result === 'pending' || result === 'accepted') pendingSelections.set(runnerKey, 'pending');
        else if (result === 'refused' || result === 'unpaired') pendingSelections.delete(runnerKey);
        show(result === 'accepted' ? 'account.runnerRequestSent' :
          result === 'pending' ? 'account.runnerSelectionPending' :
          result === 'refused' ? 'account.runnerSelectionRefused' :
          result === 'unpaired' ? 'account.runnerFollowUnavailable' : 'account.runnerSelectionUncertain');
      }
      // Both results handed a live attempt to the adapter. `pending` grants no
      // session access; only a later verified followState may report connection.
      accepted = result === 'accepted' || result === 'pending';
      if (accepted && selectionAbort === controller && !controller.signal.aborted) {
        selectionResolved = true;
        cancelFollow.hidden = false;
        if (earlyFollowState) {
          const state = earlyFollowState;
          earlyFollowState = null;
          reportFollowState(runner, state, controller.signal);
        }
      }
    } catch {
      if (current === generation && signedIn && !controller.signal.aborted)
        show('account.runnerSelectionUncertain');
    } finally {
      clearTimeout(timeout);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      if (selectionAbort === controller && !accepted) {
        try { unclaimed = selection?.wasClaimed?.(controller.signal) === false; }
        catch { /* Missing claim evidence keeps the one-shot reservation. */ }
        if (unclaimed) pendingSelections.delete(runnerKey);
        selectionAbort = null; selectionResolved = false; pendingRunner = null;
        earlyFollowState = null;
      }
      if (current === generation && signedIn) {
        if (controller.signal.aborted && statusKey !== 'account.runnerFollowCancelled')
          show(unclaimed ? 'account.runnerSelectionRetryable' : 'account.runnerSelectionUncertain');
        else if (unclaimed && statusKey === 'account.runnerSelectionUncertain')
          show('account.runnerSelectionRetryable');
        if (!accepted || controller.signal.aborted) syncSelectionButtons();
      }
    }
  }
  function observeRegistration(controller: AbortController, current: number,
    inventory: Promise<RemoteDiscoveryResult>) {
  if (attachment) {
    const readVersion = ++observation;
    if (!pin.textContent) showAttachment('account.attachment.loading');
    const {requestId, read: check} = attachment;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    const timedOut = () => {
      if (current === generation && readVersion === observation && !pin.textContent) showAttachment('account.attachment.unavailable');
    };
    signal.addEventListener('abort', timedOut, {once: true});
    void observeAttachment(requestId, signal, check, () => inventory).then(result => {
      signal.removeEventListener('abort', timedOut);
      if (current === generation && readVersion === observation && !signal.aborted && result.kind !== 'stale') {
        if (confirmationAttempted && result.kind === 'pending_local_confirmation') {
          showAttachment('account.attachment.unacknowledged');
          return;
        }
        if (['registered', 'expired', 'refused', 'checking', 'inventory_pending'].includes(result.kind)) {
          add.hidden = true; clearProof();
        }
        if (result.kind === 'registered' && attempt?.prepareBinding && !bindingPanel.isConnected)
          host.append(bindingPanel);
        showAttachment(pin.textContent ? 'account.attachment.compare' : attachmentLabels[result.kind]);
      }
    });
  }
  }
  async function load(automatic = false) {
    if (!signedIn) return;
    active?.abort();
    // An automatic inventory update shares the selection's generation and status.
    const preserveSelection = automatic && !!selectionAbort;
    // Refreshing registrations must not discard an already handed-off follow.
    // An unsettled POST remains uncertain and is aborted without replay.
    if (!preserveSelection && !selectionResolved) {
      selectionAbort?.abort(); selectionAbort = null;
      earlyFollowState = null;
      pendingRunner = null; cancelFollow.hidden = true;
    }
    const controller = new AbortController(); active = controller;
    const current = preserveSelection ? generation : ++generation;
    refresh.disabled = true; add.disabled = true;
    if (!preserveSelection) {
      filterLabel.hidden = true;
      list.replaceChildren(); show('account.runnerLoading');
    }
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const inventory = discoverRemoteRegistrations(controller.signal, read);
      observeRegistration(controller, current, inventory);
      const result = await inventory;
      if (current !== generation) return;
      if (preserveSelection && (controller.signal.aborted || result.kind !== 'ready')) return;
      if (controller.signal.aborted) { show('account.runnerUnavailable'); return; }
      if (result.kind === 'ready') {
        const previousFilter = filter.value;
        list.replaceChildren();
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
            button.disabled = reloadRequired || !!selectionAbort || pendingSelections.has(runnerRegistrationKey(runner));
            button.textContent = t('account.runnerSelect');
            button.setAttribute('aria-label', `${t('account.runnerSelect')} ${runner.runnerId}` +
              ((registrationsPerRunner.get(runner.runnerId) ?? 0) > 1 ? ` ${runner.registrationId}` : ''));
            button.addEventListener('click', () => { void choose(runner); });
            item.append(button);
          }
          list.append(item);
        }
        filterRows();
        if (!preserveSelection && !attachment && !selectionAbort && !connectedRunner && selection?.resumeRegistration) {
          const before = selectionSerial;
          const runner = await selection.resumeRegistration(result.registrations).catch(() => undefined);
          if (current !== generation || controller.signal.aborted || selectionAbort || connectedRunner || before !== selectionSerial) return;
          if (runner && result.registrations.includes(runner)) { void choose(runner, undefined, true); return; }
        }
        if (!preserveSelection) show(followStatus ?? (pendingSelections.size ? ([...pendingSelections.values()].includes('uncertain')
          ? 'account.runnerSelectionUncertain' : 'account.runnerSelectionPending') :
          result.registrations.length ? 'account.runnerRegistered' : 'account.runnerEmpty'));
      } else show(result.kind === 'unauthorized' ? 'account.runnerExpired' : 'account.runnerUnavailable');
    } finally {
      clearTimeout(timeout);
      if (current === generation) { if (!attachment) active = null; refresh.disabled = false; add.disabled = reloadRequired; }
    }
  }
  function selectRunnerSession(runner: RemoteRegistration, sessions: readonly ExactRunnerSession[], signal: AbortSignal, resume?: ExactRunnerSession) {
    cancelSessionChoice?.();
    if (!signedIn || signal.aborted || sessions.length > 256) return Promise.resolve(null);
    const anchor = doc.getElementById('list');
    if (!anchor) return Promise.resolve(null);
    let settled = false, remove: () => void;
    const menu = doc.createElement('section');
    menu.className = 'account-runner-session-menu';
    const details = doc.createElement('details');
    const heading = doc.createElement('summary');
    heading.className = 'group';
    heading.textContent = t('account.runnerSessions', {count: sessions.length});
    const source = doc.createElement('p');
    source.textContent = t('account.runnerSessionSource', {runner: runner.runnerId,
      registration: runner.registrationId});
    details.append(heading, source);
    const list = doc.createElement('ul');
    const switchTo = (target: ExactRunnerSession, recoveryDelay?: number) => {
      if (!owner || owner.signal !== connectedSignal || selectionAbort || reloadRequired ||
          !selection?.beginSwitch?.(owner.signal, target, recoveryDelay)) return false;
      connectedSignal = null; connectedRunner = null;
      owner.abort();
      remove();
      if (recoveryDelay !== undefined && (recoveryDelay > 0 || doc.defaultView?.navigator.onLine === false)) {
        // The lost channel cannot own the timer. The reserved replacement
        // belongs to this login and is superseded by any later selection.
        const pending = selection, serial = selectionSerial;
        const resume = () => {
          recoveryTimer = undefined;
          if (!signedIn || pending !== selection || serial !== selectionSerial ||
              reloadRequired || selectionAbort || connectedSignal) return;
          const recovery = pending.canResumeSwitch?.();
          if (recovery === 'redirecting') return;
          if (recovery === false) { show('account.runnerFollowFailed'); return; }
          // Do not start the one-shot selection's timeout during an outage.
          // Recheck identity, logout and pending work when connectivity returns.
          const view = doc.defaultView;
          if (view?.navigator.onLine === false) {
            recoveryOnline ??= new AbortController();
            whenOnline(view, recoveryOnline.signal, resume);
            return;
          }
          void choose(runner, target);
        };
        if (recoveryDelay > 0) recoveryTimer = setTimeout(resume, recoveryDelay);
        else resume();
      } else void choose(runner, target);
      return true;
    };
    const entries = new Map<ExactRunnerSession, HTMLLIElement>();
    const headings = new Map<HTMLElement, {title: string; rows: HTMLLIElement[]}>();
    const filter = doc.querySelector<HTMLInputElement>('#filter');
    const noMatch = doc.createElement('div');
    noMatch.className = 'runner-filter-empty';
    const message = doc.createElement('p');
    message.setAttribute('aria-live', 'polite');
    const clear = doc.createElement('button');
    clear.type = 'button';
    clear.className = 'btn';
    noMatch.append(message, clear);
    clear.addEventListener('click', () => {
      if (!filter || signal.aborted || !menu.isConnected) return;
      filter.value = '';
      filter.dispatchEvent(new Event('input', {bubbles: true}));
      filter.focus({preventScroll: true});
    });
    const applyFilter = () => {
      const term = filter?.value.trim().toLowerCase() ?? '';
      let matches = 0;
      for (const item of entries.values()) {
        item.hidden = !item.dataset.name?.includes(term);
        if (!item.hidden) matches++;
      }
      if (term && entries.size && !matches) {
        if (!noMatch.parentNode) list.after(noMatch);
      } else noMatch.remove();
      for (const [heading, {title, rows}] of headings) {
        const visible = rows.filter(row => !row.hidden).length;
        heading.hidden = visible === 0;
        heading.textContent = title + ' (' + visible + ')';
      }
    };
    const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = 'btn';
    cancel.textContent = t('account.runnerSessionCancel');
    let finish: (value: ExactRunnerSession | null) => void = () => {};
    const refreshRows: Array<() => void> = [];
    let refreshWorkspace: (() => void) | undefined;
    if (!sessions.length) {
      const empty = doc.createElement('p'); empty.textContent = t('account.runnerSessionEmpty');
      refreshWorkspace = () => { empty.textContent = t('account.runnerSessionEmpty'); };
      menu.append(details, empty, cancel);
    } else {
      const counts = new Map<string, number>();
      for (const row of sessions) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
      for (const session of sessions) {
        const item = doc.createElement('li');
        const display = session.display;
        const row = {...display, name: session.name};
        const button = doc.createElement('button'); button.type = 'button'; button.className = 'item';
        const top = doc.createElement('span'); top.className = 'top';
        const dot = doc.createElement('span'); dot.className = 'dot'; dot.setAttribute('aria-hidden', 'true');
        const name = doc.createElement('span'); name.className = 'name'; name.textContent = sessionTitle(row);
        top.append(dot, name);
        if (row.agent) {
          const tag = doc.createElement('span'); tag.className = 'tag'; tag.textContent = row.agent;
          top.append(tag);
        }
        button.append(top);
        if (display && (row.label || row.directory)) {
          const meta = doc.createElement('small'); meta.className = 'meta';
          meta.textContent = sessionLocation(row);
          if (meta.textContent) button.append(meta);
        }
        const created = doc.createElement('small');
        created.className = 'account-runner-session-created';
        const createdLabel = `${new Date(session.created * 1000).toLocaleString()} (${session.created})`;
        const translateRow = () => {
          created.textContent = t('account.runnerSessionCreated', {created: createdLabel});
          button.setAttribute('aria-label', t('account.runnerSessionSelect',
            {runner: runner.runnerId, registration: runner.registrationId, session: display?.label ? display.label + ' · ' + session.name : session.name, created: createdLabel}));
          button.title = session.name + ' · ' + created.textContent;
        };
        translateRow();
        refreshRows.push(translateRow);
        if (counts.get(session.name)! > 1) {
          created.classList.add('meta');
          button.append(created);
        }
        button.addEventListener('click', () => {
          if (button.disabled || signal.aborted) return;
          const target = {name: session.name, created: session.created};
          if (button.hasAttribute('aria-current')) { sidebar?.open?.(target); return; }
          if (settled) {
            switchTo(target);
            return;
          }
          finish(target);
        });
        item.dataset.name = sessionSearch(row);
        entries.set(session, item);
        item.append(button); list.append(item);
      }
      if (sessions.some(s => s.display)) {
        menu.dataset.workspace = 'true';
        const description = doc.createElement('p');
        let projectsView = false;
        menu.append(description);
        const renderWorkspace = (projects: boolean) => {
          projectsView = projects;
          description.textContent = t('account.runnerProjectGroups');
          description.hidden = !projects;
          headings.clear();
          list.replaceChildren();
          const groups = new Map<string, HTMLLIElement[]>();
          // The integer-only inventory encodes an absent rank as -1.
          const order = ({created, display}: ExactRunnerSession) =>
            ({created, rank: display && display.rank >= 0 ? display.rank : null});
          const sorted = [...sessions].sort((a,b) => Number(!!b.display?.pinned) - Number(!!a.display?.pinned) ||
            compareSessionOrder(order(a), order(b)));
          for (const row of sorted) {
            const d = row.display;
            const key = projects ? d?.project || d?.directory || t('work.noProject')
              : d?.pinned ? '★ ' + t('pins.groupLabel') : d?.folder || t('folderDialog.noFolder');
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key)!.push(entries.get(row)!);
          }
          for (const [key, items] of groups) {
            const heading = doc.createElement('li');
            heading.className = 'group';
            headings.set(heading, {title: key, rows: items});
            list.append(heading, ...items);
          }
          applyFilter();
        };
        refreshWorkspace = () => {
          const focused = list.contains(doc.activeElement) ? doc.activeElement as HTMLElement : null;
          renderWorkspace(projectsView);
          focused?.focus({preventScroll: true});
        };
        menu.addEventListener('mesh-workspace-view', e => renderWorkspace((e as CustomEvent).detail === 'projects'));
        renderWorkspace(false);
      }
      const translateFilter = () => {
        message.textContent = t('account.runnerSessionNoMatch');
        clear.textContent = t('account.runnerSessionClearFilter');
      };
      translateFilter();
      refreshRows.push(translateFilter);
      menu.append(details, list, cancel);
    }
    const owner = selectionAbort;
    anchor.before(menu);
    filter?.addEventListener('input', applyFilter);
    applyFilter();
    return new Promise<ExactRunnerSession | null>(resolve => {
      const progress = new AbortController();
      let removed = false;
      remove = () => {
        if (removed) return;
        removed = true;
        progress.abort();
        signal.removeEventListener('abort', remove);
        filter?.removeEventListener('input', applyFilter);
        if (menu.dataset.workspace) menu.dispatchEvent(new Event('mesh-workspace-end'));
        menu.remove();
        if (cancelSessionChoice === remove) {
          cancelSessionChoice = null; refreshMenu = null; terminalReady = null; resumeCurrent = null;
        }
        if (!settled) { settled = true; resolve(null); }
        sidebar?.finished(false);
      };
      finish = (value: ExactRunnerSession | null) => {
        if (settled || !value) return;
        settled = true;
        resolve(value);
        if (!sidebar?.open || !doc.body.classList.contains('public-account-auth-enabled')) {
          remove();
          sidebar?.finished(true);
          return;
        }
        const attempt = selectionAbort?.signal;
        const buttons = list.querySelectorAll('button');
        const selected = entries.get(sessions.find(row => row.name === value.name && row.created === value.created)!)!.querySelector('button')!;
        for (const button of buttons) button.disabled = true;
        selected.setAttribute('aria-current', 'true');
        selected.classList.add('sel');
        const status = doc.createElement('p');
        status.setAttribute('role', 'status');
        status.textContent = t('account.runnerHistory', {session: value.name});
        doc.defaultView?.addEventListener('mesh-runner-awaiting-control', () => {
          if (owner === selectionAbort) status.textContent = t('account.runnerOpening', {session: value.name});
        }, {once: true, signal: progress.signal});
        doc.defaultView?.addEventListener('mesh-runner-starting', () => {
          if (owner !== selectionAbort) return;
          cancel.hidden = true;
          status.textContent = t('account.runnerStarting', {session: value.name});
        }, {once: true, signal: progress.signal});
        details.after(status, cancel);
        menu.scrollTop = 0;
        terminalReady = current => {
          if (signal.aborted || attempt !== current || current.aborted) return;
          terminalReady = null;
          progress.abort();
          cancel.hidden = true;
          const open = () => {
            if (current.aborted || signal.aborted || connectedSignal !== current || !menu.isConnected) return true;
            if (!sidebar.open?.(value)) return false;
            status.remove();
            selected.disabled = false;
            if (selection?.beginSwitch) for (const button of buttons) button.disabled = false;
            resumeCurrent = attempt => {
              if (attempt !== current || current.aborted || signal.aborted || !menu.isConnected ||
                  connectedSignal !== current || selectionAbort || reloadRequired) return;
              const now = performance.now();
              const delay = Math.max(0, Math.ceil(lastRecovery + 30_000 - now));
              lastRecovery = now + delay;
              if (switchTo(value, delay)) show('account.runnerReconnecting');
            };
            return true;
          };
          // The first listing may settle without a usable snapshot. Refresh
          // only the inventory, never the invitation or the consent request.
          if (!open()) void Promise.resolve().then(() => sidebar.refresh?.()).catch(() => {}).then(() => {
            if (open()) return;
            status.textContent = t('account.runnerFollowFailed');
            doc.defaultView?.dispatchEvent(new Event('mesh-runner-ui-unavailable'));
          });
        };
      };
      cancelSessionChoice = remove;
      refreshMenu = () => {
        heading.textContent = t('account.runnerSessions', {count: sessions.length});
        source.textContent = t('account.runnerSessionSource', {runner: runner.runnerId, registration: runner.registrationId});
        cancel.textContent = t('account.runnerSessionCancel');
        for (const refresh of refreshRows) refresh();
        refreshWorkspace?.();
      };
      cancel.addEventListener('click', () => {
        if (owner && owner === selectionAbort && selectionResolved) cancelFollow.click();
        else remove();
      });
      signal.addEventListener('abort', remove, {once: true});
      if (resume && owner && !switchTarget) switchTarget = {owner: owner.signal, session: resume};
      if (switchTarget && switchTarget.owner === owner?.signal) {
        const requested = switchTarget.session;
        switchTarget = null;
        const fresh = sessions.find(row => row.name === requested.name && row.created === requested.created);
        if (fresh) finish({name: fresh.name, created: fresh.created});
      }
      try { sidebar?.show(); }
      catch { remove(); }
    });
  }
  function reportFollowState(runner: RemoteRegistration, state: 'connected' | 'failed', attemptSignal?: AbortSignal) {
    if (!signedIn || !runner || !attemptSignal || attemptSignal.aborted) return;
    const sameRunner = (other: RemoteRegistration) =>
      runner.registrationId === other.registrationId && runner.runnerId === other.runnerId;
    const currentAttempt = selectionAbort && pendingRunner && sameRunner(pendingRunner) &&
      attemptSignal === selectionAbort.signal;
    if (currentAttempt && !selectionResolved) {
      earlyFollowState = state;
      return;
    }
    if (currentAttempt && selectionResolved) {
      const owner = selectionAbort;
      pendingSelections.delete(runnerRegistrationKey(runner));
      selectionAbort = null; selectionResolved = false; pendingRunner = null; cancelFollow.hidden = true;
      earlyFollowState = null;
      if (state === 'connected') { connectedRunner = runner; connectedSignal = attemptSignal; terminalReady?.(attemptSignal); }
      if (state === 'failed' && sidebar?.recover && doc.body.classList.contains('public-account-auth-enabled')) {
        owner?.abort();
        cancelSessionChoice?.();
        sidebar.recover();
      }
      followStatus = state === 'connected' ? 'account.runnerConnected' : 'account.runnerFollowFailed';
      show(followStatus);
      syncSelectionButtons();
    } else if (state === 'failed' && connectedRunner && sameRunner(connectedRunner) &&
        attemptSignal === connectedSignal) {
      // A previous connection may fail while a replacement is selecting.
      // That does not settle or release the replacement's reservation.
      connectedRunner = null; connectedSignal = null;
      if (!selectionAbort) {
        followStatus = 'account.runnerFollowFailed';
        show(followStatus);
      }
    }
  }
  refresh.addEventListener('click', () => { void load(); });
  return {
    followState: reportFollowState,
    resumeRunner(attempt: AbortSignal) { resumeCurrent?.(attempt); },
    requireReload() {
      if (!signedIn) return;
      reloadRequired = true; add.disabled = true;
      show('account.remoteRetryRequired');
      syncSelectionButtons();
    },
    signedIn(select?: RemoteRunnerSelection, pending?: NonNullable<typeof attachment>, source?: typeof attempt) {
      this.signedOut();
      attachment = pending ?? null;
      attempt = source;
      add.hidden = !source || !!pending;
      add.disabled = false;
      signedIn = true; selection = select ?? null;
      // The panel may have mounted before the language catalog finished loading.
      this.retranslate();
      host.hidden = false; void load();
    },
    signedOut() {
      cancelSessionChoice?.(); cancelSessionChoice = null;
      connectedRunner = null;
      connectedSignal = null;
      cancelRecovery();
      resumeCurrent = null; lastRecovery = -Infinity;
      switchTarget = null;
      followStatus = null;
      reloadRequired = false;
      pendingSelections.clear();
      ++generation; active?.abort(); active = null; selectionAbort?.abort(); selectionAbort = null;
      selectionResolved = false;
      earlyFollowState = null;
      pendingRunner = null;
      attemptController?.abort(); attemptController = null;
      clearProof();
      resetBinding();
      attempt = undefined; add.hidden = true; addKey = 'account.attachment.add';
      confirmationAttempted = false;
      attachment = null; showAttachment('');
      signedIn = false; selection = null;
      cancelFollow.hidden = true;
      list.replaceChildren(); filter.value = ''; filterLabel.hidden = true;
      statusKey = ''; status.textContent = ''; refresh.disabled = false; host.hidden = true;
    },
    retranslate() {
      if (!signedIn) return;
      showAttachment(noticeKey);
      renderBinding(bindingKey);
      add.textContent = t(addKey);
      prompt.textContent = t('account.attachment.proof');
      verify.textContent = t(proofKey);
      instructions.textContent = t('account.attachment.transfer');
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
      refreshMenu?.();
    },
    selectRunnerSession,
    dispose() { this.signedOut(); refresh.remove(); },
  };
}
