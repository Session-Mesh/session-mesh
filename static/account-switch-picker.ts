// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { browserStorage } from './page-persistence.ts';

type Agent = {type?: unknown; status?: unknown; session_id?: unknown; foreground?: unknown;
  pid?: unknown; started?: unknown};
type Session = {kind?: unknown; id?: unknown; created?: unknown; account?: unknown;
  account_context_revision?: unknown; default_context_revision?: unknown; switch_qualified?: unknown;
  agent?: Agent | null; switch_waiting_for?: unknown};
type SwitchBackend = 'claude' | 'codex' | 'pi' | 'opencode';
export type SwitchSource = {id: string; created: number; agent: SwitchBackend; account: string;
  context_revision: string; conversation: string; agent_pid: number; agent_started: number; interrupt?: true};
export type SwitchTarget = {id: string; label: string; context_revision: string | null};
export type SwitchReceipt = {id: string; state: string; result?: {error?: string; code?: string} | null};
type Remembered = {source: Pick<SwitchSource, 'id' | 'created' | 'agent'>; id: string | null; state: string; error?: string};
type Profile = {backend?: unknown; id?: unknown; label?: unknown; context_revision?: unknown;
  enabled?: unknown; switch_qualified?: unknown; managed?: unknown};
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const accountId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value);
const switchBackend = (value: unknown): value is SwitchBackend =>
  value === 'claude' || value === 'codex' || value === 'pi' || value === 'opencode';

/** This is a presentation gate, not authority: the server checks the native host again. */
export function switchSource(session: Session | null | undefined, authoritative: boolean): SwitchSource | null {
  if (!authoritative || session?.kind !== 'mesh' || session.switch_qualified !== true
    || typeof session.id !== 'string'
    || !/^[A-Za-z0-9_-]{1,48}$/.test(session.id)
    || typeof session.created !== 'number' || !Number.isFinite(session.created) || session.created <= 0
    || !switchBackend(session.agent?.type)
    || session.agent.foreground !== true || session.switch_waiting_for === 'opencode_inbox'
    || (session.agent.status !== 'idle' && (session.agent.type === 'opencode'
      || !(['busy', 'waiting', 'error'] as unknown[]).includes(session.agent.status)))
    || typeof session.agent.pid !== 'number' || !Number.isSafeInteger(session.agent.pid) || session.agent.pid <= 0
    || typeof session.agent.started !== 'number' || !Number.isFinite(session.agent.started) || session.agent.started <= 0
    || typeof session.agent.session_id !== 'string'
    || !(session.agent.type === 'opencode' ? /^ses_[A-Za-z0-9]{1,96}$/ : /^[0-9A-Za-z][0-9A-Za-z_-]{7,63}$/)
      .test(session.agent.session_id)) return null;
  const account = session.account == null || session.account === '' ? 'default' : session.account;
  const revision = account === 'default' ? session.default_context_revision : session.account_context_revision;
  if (!accountId(account) || !digest(revision) || ((session.agent.type === 'pi' || session.agent.type === 'opencode') && account === 'default')) return null;
  return {id: session.id, created: session.created, agent: session.agent.type, account,
    context_revision: revision, conversation: session.agent.session_id,
    agent_pid: session.agent.pid, agent_started: session.agent.started,
    ...(session.agent.status === 'idle' ? {} : {interrupt: true as const})};
}

export type SwitchBlocker = 'unavailable' | 'noRevision' | 'opencodePending' | 'busy' | 'noConversation';

/** Why a session offers no switch, for a one-line notice; null exactly when `switchSource` is non-null.
 * Presentation only: the server decides. */
export function switchBlocker(session: Session | null | undefined, authoritative: boolean): SwitchBlocker | null {
  if (switchSource(session, authoritative) !== null) return null;
  if (!authoritative || session?.kind !== 'mesh' || typeof session.id !== 'string'
    || !/^[A-Za-z0-9_-]{1,48}$/.test(session.id) || !switchBackend(session.agent?.type)) return 'unavailable';
  const account = session.account == null || session.account === '' ? 'default' : session.account;
  if (!accountId(account) || ((session.agent.type === 'pi' || session.agent.type === 'opencode') && account === 'default'))
    return 'unavailable';
  const revision = account === 'default' ? session.default_context_revision : session.account_context_revision;
  if (!digest(revision)) return 'noRevision';
  if (session.switch_qualified !== true) return 'unavailable';
  if (session.switch_waiting_for === 'opencode_inbox') return 'opencodePending';
  if (session.agent.status !== 'idle' || session.agent.foreground !== true) return 'busy';
  const conversation = session.agent.session_id;
  if (typeof conversation !== 'string' || conversation === ''
    || !(session.agent.type === 'opencode' ? /^ses_[A-Za-z0-9]{1,96}$/ : /^[0-9A-Za-z][0-9A-Za-z_-]{7,63}$/).test(conversation))
    return 'noConversation';
  return 'unavailable';
}

export function sameSwitchSource(snapshot: SwitchSource, current: Session | null | undefined,
  authoritative = true): boolean {
  const latest = switchSource(current, authoritative);
  return latest !== null && snapshot.interrupt === latest.interrupt && Object.keys(snapshot).every(key =>
    latest[key as keyof SwitchSource] === snapshot[key as keyof SwitchSource]);
}

export function switchTargets(source: SwitchSource, profiles: readonly Profile[]): SwitchTarget[] {
  const backend = source.agent === 'opencode' ? 'opencode-v2' : source.agent;
  return profiles.filter(p => p.backend === backend && p.enabled === true && p.switch_qualified === true
    && p.managed !== true && accountId(p.id) && p.id !== 'default' && p.id !== source.account
    && !profiles.some(other => other.backend === backend && other.id !== p.id
      && typeof other.label === 'string' && other.label.toLowerCase() === p.id)
    && digest(p.context_revision) && typeof p.label === 'string' && p.label.length > 0)
    .map(p => ({id: p.id as string, label: p.label as string, context_revision: p.context_revision as string}));
}

export function createAccountSwitchPicker(dialog: HTMLDialogElement, ports: {
  source(): {session: Session; authoritative: boolean} | null;
  profiles(): Promise<readonly Profile[]>;
  submit(source: SwitchSource, target: SwitchTarget): Promise<SwitchReceipt | null>;
  status(id: string): Promise<SwitchReceipt>;
  label(session: Session): string;
  t(key: string, params?: Record<string, string>): string;
  serverText(text: string): string;
  notice(message: string): void;
  /** The current badge of the session, when a re-render replaced the element that opened the picker. */
  anchor?(): HTMLElement | null;
}) {
  const doc = dialog.ownerDocument;
  const from = dialog.querySelector<HTMLElement>('[data-switch-from]')!;
  const to = dialog.querySelector<HTMLElement>('[data-switch-to]')!;
  const warning = dialog.querySelector<HTMLElement>('[data-switch-warning]')!;
  const status = dialog.querySelector<HTMLElement>('[data-switch-status]')!;
  const confirm = dialog.querySelector<HTMLButtonElement>('[data-switch-confirm]')!;
  const cancel = dialog.querySelector<HTMLButtonElement>('[data-switch-cancel]')!;
  let selected: SwitchSource | null = null, chosen: SwitchTarget | null = null, busy = false, sequence = 0;
  let trigger: HTMLElement | null = null;
  // The destination list is a dropdown anchored on the badge; the dialog only confirms one choice.
  const menu = doc.createElement('div');
  menu.className = 'account-switch-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('data-switch-menu', '');
  menu.hidden = true;
  let menuOwner: HTMLElement | null = null, menuSource: SwitchSource | null = null;
  const win = doc.defaultView!;
  const badgeOf = (element: HTMLElement | null) =>
    element?.isConnected ? element : ports.anchor?.() ?? null;
  const items = () => [...menu.querySelectorAll<HTMLButtonElement>('[role=menuitem]')];
  const closeMenu = (restoreFocus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    menu.replaceChildren();
    menu.remove();
    menuSource = null;
    const owner = menuOwner;
    menuOwner = null;
    owner?.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('pointerdown', onOutside, true);
    doc.removeEventListener('scroll', onScroll, true);
    win.removeEventListener('resize', onResize);
    if (restoreFocus) badgeOf(owner)?.focus({preventScroll: true});
  };
  const onOutside = (event: Event) => {
    const node = event.target as Node | null;
    if (node && (menu.contains(node) || menuOwner?.contains(node))) return;
    closeMenu();
  };
  const onScroll = (event: Event) => { if (!menu.contains(event.target as Node | null)) closeMenu(); };
  const onResize = () => closeMenu();
  menu.addEventListener('keydown', event => {
    const list = items(), index = list.indexOf(doc.activeElement as HTMLButtonElement);
    const move = (to: number) => { event.preventDefault(); list[(to + list.length) % list.length]?.focus(); };
    if (event.key === 'ArrowDown') move(index + 1);
    else if (event.key === 'ArrowUp') move(index < 0 ? -1 : index - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(-1);
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); }
    else if (event.key === 'Tab') closeMenu(true);
  });
  let displayedReceipt: Remembered | null = null, receiptGeneration = 0;
  const storageKey = 'mesh.accountSwitchReceipts.v1';
  const receipts = new Map<string, Remembered>();
  const keyOf = (session: Session) => `${session.id}:${session.created}:${session.agent?.type}`;
  const storageLimit = 8192;
  let storageReadable = true;
  try {
    const raw = browserStorage(doc.defaultView, 'session')?.getItem(storageKey);
    if (raw && raw.length > storageLimit) storageReadable = false;
    else if (raw) {
      for (const item of JSON.parse(raw) as Remembered[]) {
        if (item?.source && typeof item.source.id === 'string' && typeof item.source.created === 'number'
          && switchBackend(item.source.agent)
          && (item.id === null || typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item.id)))
          receipts.set(keyOf({id: item.source.id, created: item.source.created,
            agent: {type: item.source.agent}}), item);
      }
    }
  } catch { storageReadable = false; }
  const persist = () => {
    if (!storageReadable || !doc.defaultView) return false;
    const entries = [...receipts.values()].filter(item => !['completed', 'failed'].includes(item.state));
    const reserved = entries.map(({source}) => ({source, id: 'x'.repeat(64), state: 'execution_unknown'}));
    if (JSON.stringify(reserved).length > storageLimit) return false;
    const raw = JSON.stringify(entries.map(({source, id, state}) => ({source, id, state})));
    try {
      browserStorage(doc.defaultView, 'session')?.setItem(storageKey, raw);
      return true;
    } catch { return false; }
  };
  const receiptFor = (session: Session | null | undefined) => session && receipts.get(keyOf(session));
  const showReceipt = (receipt: Remembered) => {
    to.hidden = true;
    confirm.disabled = true;
    cancel.textContent = ports.t('common.close');
    warning.textContent = '';
    const key = receipt.state === 'completed' ? 'completed'
      : receipt.state === 'failed' ? 'failed'
        : receipt.state === 'unknown' || receipt.state === 'execution_unknown' ? 'unknown' : 'admitted';
    status.textContent = ports.t(`accountSwitch.${key}`)
      + (key === 'failed' && receipt.error ? ` ${ports.serverText(receipt.error)}` : '');
  };
  const refreshReceipt = async (receipt: Remembered, generation: number, failures = 0) => {
    const displayed = () => dialog.open && receiptGeneration === generation && displayedReceipt === receipt;
    if (!receipt.id || !displayed() || receipt.state === 'completed' || receipt.state === 'failed') return;
    try {
      const observed = await ports.status(receipt.id);
      if (!displayed()) return;
      if (observed.id !== receipt.id || !['approved', 'executing', 'completed', 'failed', 'execution_unknown'].includes(observed.state))
        throw new Error();
      // Only a verified no-stop and released fence permits a fresh choice.
      if (observed.state === 'failed' && observed.result?.code === 'switch_interrupt_stale') {
        const {id, created, agent} = receipt.source;
        const key = keyOf({id, created, agent: {type: agent}});
        if (receipts.get(key) !== receipt) return;
        receipts.delete(key);
        persist();
        busy = false;
        cancel.disabled = false;
        dialog.close();
        ports.notice(ports.t('accountSwitch.stale'));
        return;
      }
      receipt.state = observed.state;
      if (typeof observed.result?.error === 'string') receipt.error = observed.result.error;
      else delete receipt.error;
      failures = 0;
    } catch {
      if (!displayed()) return;
      receipt.state = 'unknown';
      failures = Math.min(failures + 1, 3);
    }
    if (receipt.state === 'completed') {
      const {id, created, agent} = receipt.source;
      receipts.delete(keyOf({id, created, agent: {type: agent}}));
    }
    persist();
    showReceipt(receipt);
    if (!['completed', 'failed', 'execution_unknown'].includes(receipt.state))
      doc.defaultView?.setTimeout(() => { void refreshReceipt(receipt, generation, failures); }, 800 * 2 ** failures);
  };
  const displayReceipt = (receipt: Remembered) => {
    displayedReceipt = receipt;
    showReceipt(receipt);
    void refreshReceipt(receipt, ++receiptGeneration);
  };
  const current = () => {
    const now = ports.source();
    return selected !== null && now && sameSwitchSource(selected, now.session, now.authoritative);
  };
  const revalidate = () => {
    if (menuSource) {
      const now = ports.source();
      if (!now || !sameSwitchSource(menuSource, now.session, now.authoritative)) {
        closeMenu();
        ports.notice(ports.t('accountSwitch.stale'));
      }
    }
    if (!dialog.open || busy || !selected) return; // an admitted receipt remains visible during inventory changes
    if (!current()) {
      dialog.close();
      ports.notice(ports.t('accountSwitch.stale'));
    }
  };
  dialog.addEventListener('close', () => {
    selected = null;
    chosen = null;
    displayedReceipt = null;
    // Do not rely on the browser: the element that opened the dialog was a menu item, already removed.
    const active = doc.activeElement;
    if (!active || active === doc.body || active === doc.documentElement || dialog.contains(active))
      badgeOf(trigger)?.focus({preventScroll: true});
    trigger = null;
  });
  cancel.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  confirm.addEventListener('click', () => {
    if (busy || !selected || !current()) {
      revalidate();
      return;
    }
    const target = chosen;
    if (!target) return;
    const source = selected;
    const key = keyOf({id: source.id, created: source.created, agent: {type: source.agent}});
    if (receipts.has(key)) return;
    const receipt: Remembered = {
      source: {id: source.id, created: source.created, agent: source.agent},
      id: null, state: 'unknown',
    };
    receipts.set(key, receipt);
    if (!persist()) {
      receipts.delete(key);
      status.textContent = ports.t('accountSwitch.unavailable');
      return;
    }
    busy = true; confirm.disabled = true; cancel.disabled = true;
    selected = null;
    displayedReceipt = receipt;
    status.textContent = ports.t('accountSwitch.submitting');
    const ownsDisplay = () => dialog.open && displayedReceipt === receipt;
    const settle = () => {
      if (!ownsDisplay()) return;
      busy = false; cancel.disabled = false;
      displayReceipt(receipt);
    };
    const deadline = doc.defaultView!.setTimeout(settle, 10000);
    // Observe the original request even after the UI deadline, without sending it again.
    void Promise.resolve().then(() => ports.submit(source, target)).then(received => {
      if (received === null) {
        receipts.delete(key);
        persist();
        if (ownsDisplay()) {
          busy = false; cancel.disabled = false;
          dialog.close();
          ports.notice(ports.t('accountSwitch.stale'));
        }
        return;
      }
      if (!received || typeof received.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(received.id)
        || received.state !== 'approved') return;
      receipt.id = received.id;
      receipt.state = received.state;
      persist();
    }).catch(() => {
      // A transport failure leaves the pre-submission marker in place.
    }).finally(() => {
      doc.defaultView!.clearTimeout(deadline);
      settle();
    });
  });
  const confirmChoice = (source: SwitchSource, target: SwitchTarget, fromText: string) => {
    const now = ports.source();
    if (!now || !sameSwitchSource(source, now.session, now.authoritative)) {
      ports.notice(ports.t('accountSwitch.stale'));
      return;
    }
    selected = source; chosen = target;
    to.hidden = false;
    to.textContent = ports.t('accountSwitch.to', {account: target.label});
    cancel.textContent = ports.t('common.cancel');
    from.textContent = fromText;
    confirm.textContent = ports.t(source.interrupt ? 'accountSwitch.interrupt' : 'accountSwitch.confirm');
    warning.textContent = (source.interrupt ? ports.t('accountSwitch.interruptWarning') + ' ' : '')
      + ports.t('accountSwitch.warning', {to: target.label});
    status.textContent = ''; confirm.disabled = false;
    dialog.showModal(); cancel.focus();
  };
  const openMenu = (element: HTMLElement, source: SwitchSource, targets: SwitchTarget[], fromText: string) => {
    closeMenu();
    menu.setAttribute('aria-label', ports.t('accountSwitch.destination'));
    menu.replaceChildren(...targets.map(target => {
      const item = doc.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.dataset.account = target.id;
      item.textContent = target.label;
      item.addEventListener('click', () => {
        closeMenu();
        trigger = element;
        confirmChoice(source, target, fromText);
      });
      return item;
    }));
    menu.style.cssText = '';
    menu.hidden = false;
    doc.body.append(menu);
    if (!win.matchMedia('(max-width: 600px)').matches) {
      const anchor = element.getBoundingClientRect(), box = menu.getBoundingClientRect();
      const left = Math.max(4, Math.min(anchor.left, win.innerWidth - box.width - 4));
      const below = anchor.bottom + 4, fits = below + box.height <= win.innerHeight - 4;
      menu.style.left = `${left}px`;
      menu.style.top = `${fits ? below : Math.max(4, anchor.top - box.height - 4)}px`;
    }
    menuOwner = element; menuSource = source; trigger = element;
    element.setAttribute('aria-expanded', 'true');
    doc.addEventListener('pointerdown', onOutside, true);
    doc.addEventListener('scroll', onScroll, true);
    win.addEventListener('resize', onResize);
    items()[0]?.focus({preventScroll: true});
  };
  return {
    revalidate,
    closeMenu,
    hasReceipt: (session: Session | null | undefined) => !!receiptFor(session),
    async open(element: HTMLElement) {
      if (menuOwner === element) { closeMenu(true); return; }
      closeMenu();
      if (busy || dialog.open || doc.querySelector('dialog:modal')) return;
      const snapshot = ports.source();
      if (snapshot?.authoritative) {
        const previous = receiptFor(snapshot.session);
        if (previous) {
          selected = null; trigger = element;
          from.textContent = ports.t('accountSwitch.previous');
          dialog.showModal();
          displayReceipt(previous);
          cancel.focus();
          return;
        }
      }
      const source = snapshot && switchSource(snapshot.session, snapshot.authoritative);
      if (!source) {
        const reason = snapshot ? switchBlocker(snapshot.session, snapshot.authoritative) : null;
        if (reason) ports.notice(ports.t(`accountSwitch.reason.${reason}`));
        return;
      }
      const attempt = ++sequence;
      let profiles: readonly Profile[];
      try { profiles = await ports.profiles(); }
      catch { ports.notice(ports.t('accountSwitch.unavailable')); return; }
      if (busy || dialog.open || doc.querySelector('dialog:modal')) return;
      const fresh = ports.source();
      if (attempt !== sequence || !fresh || !sameSwitchSource(source, fresh.session, fresh.authoritative)) {
        ports.notice(ports.t('accountSwitch.stale')); return;
      }
      const targets = switchTargets(source, profiles);
      if (!targets.length) { ports.notice(ports.t('accountSwitch.noTargets')); return; }
      openMenu(element, source, targets, ports.t('accountSwitch.from', {session: ports.label(fresh.session),
        account: fresh.session.account === source.account && typeof fresh.session.account === 'string'
          ? String((fresh.session as Session & {account_label?: unknown}).account_label || source.account)
          : ports.t('list.accountDefault')}));
    },
  };
}
