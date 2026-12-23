// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {beginPublicAccountSignIn, completePublicAccountSignIn, validatePublicAuthConfig} from './public-account-auth.ts';
import type {PublicAccessToken, PublicAuthConfig} from './public-account-auth.ts';
import {forwardPublicAccountReauthCallback, reopenPublicAccountSignIn} from './public-account-reauth.ts';
import {createAttachmentAttempt, createPublicAccountBearerFetch, createPublicAccountRenewal} from './public-account-bearer.ts';
import type {PublicAccountFetch} from './public-account-bearer.ts';
import {readPublicPairingAccount} from './public-pairing-context.ts';
import {createPublicAccountSelection} from './public-account-selection.ts';
import {createPublicPairedRunnerSelection} from './public-account-paired-selection.ts';
import type {PublicPairedRunnerBridge} from './public-account-paired-selection.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';
import {waitForNetwork, whenOnline} from './runner-connectivity.ts';
import type {ExactRunnerSession} from './runner-output-source.ts';
import type {MeshTransport} from './transport-contract.ts';
import {makeResumeHint, saveResumeHint, takeResumeHint, resumeRegistration, sameResumeApproval, resumeTerminal} from './runner-resume.ts';
import {authTransactionStorage} from './page-persistence.ts';
import {mountVerifiedRemotePane} from './verified-remote-pane.ts';
import type {ScannedInvitation} from './runner-invitation-link.ts';
import {startVerifiedPublicMesh, type Started} from './public-interactive-mesh.ts';

declare global {
  interface Window {
    MESH_PUBLIC_RUNNER_V1_CONFIG?: {enabled?: boolean; browserRenewalV1?: boolean; runnerAttachmentV1?: boolean; stun?: string};
    MESH_PUBLIC_ACCOUNT_AUTH_CONFIG?: PublicAuthConfig;
    MESH_TAKE_PUBLIC_CALLBACK?: () => string | null;
    /** Explicitly configured host bridge. Absent on the normal local page and public site by default. */
    MESH_PUBLIC_RUNNER_PAIRING_V1?: Pick<PublicPairedRunnerBridge, 'enabled' | 'resolve' | 'interactiveMesh'> & {
      hasScan?: () => boolean; takeScan?: () => ScannedInvitation | undefined; restoreScan?: (scan?: ScannedInvitation) => void;
    };
    MeshI18n?: {t(key: string): string};
    MeshUI?: {selectRunnerSession?: (runner: RemoteRegistration, sessions: readonly ExactRunnerSession[],
      signal: AbortSignal, resume?: ExactRunnerSession) => Promise<ExactRunnerSession | null>;
      resumeRunner?: (attempt: AbortSignal) => void;
      start?: (options: {transport: MeshTransport; storagePrefix: string;
        unauthenticated: null}) => Promise<Started>};
  }
}

const config = window.MESH_PUBLIC_ACCOUNT_AUTH_CONFIG;
const section = document.querySelector<HTMLElement>('.account-remote');
const signIn = document.querySelector<HTMLButtonElement>('#account-public-sign-in');
const signOut = document.querySelector<HTMLButtonElement>('#account-public-sign-out');
const status = document.querySelector<HTMLElement>('#account-public-auth-status');
let token: PublicAccessToken | null = null;
let expiry: ReturnType<typeof setTimeout> | null = null;
let bearerFetch: PublicAccountFetch | null = null;
let lifetime = new AbortController();
let remotePane: ReturnType<typeof mountVerifiedRemotePane> | null = null;
let interactivePage: Started | null = null;
let interactiveClaimed = false;
let interactiveRecovery: HTMLElement | null = null;
let reauthenticateTerminal: (() => boolean) | undefined;

function showInteractiveRecovery() {
  if (!section || interactiveRecovery || !window.MeshI18n?.t) return;
  const notice = document.createElement('div');
  notice.className = 'account-remote-recovery';
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  message.dataset.i18n = 'account.remoteRetryHelp';
  message.textContent = window.MeshI18n.t(message.dataset.i18n);
  const reload = document.createElement('button');
  reload.type = 'button'; reload.className = 'btn';
  reload.dataset.i18n = 'account.remoteRetryPage';
  reload.textContent = window.MeshI18n.t(reload.dataset.i18n);
  reload.addEventListener('click', () => window.location.reload());
  notice.append(message, reload);
  (section.querySelector('#account-remote-title')?.parentElement ?? section).append(notice);
  interactiveRecovery = notice;
  window.dispatchEvent(new Event('mesh-runner-reload-required'));
}

function authBrowser(href = window.location.href, scan?: ScannedInvitation) {
  let transactionStorage: ReturnType<typeof authTransactionStorage>;
  try { transactionStorage = authTransactionStorage(window); }
  catch (error) {
    // No transaction can be recovered when storage is blocked; remove callback data before reporting the failure.
    window.history.replaceState(null, '', window.location.pathname);
    throw error;
  }
  if (!transactionStorage) {
    window.history.replaceState(null, '', window.location.pathname);
    throw new Error('public_account_transaction_storage_unavailable');
  }
  return {location: {href, assign: window.location.assign.bind(window.location)},
    history: window.history, transactionStorage, crypto: window.crypto, scan,
    restoreScan: window.MESH_PUBLIC_RUNNER_PAIRING_V1?.restoreScan};
}

function show(key: string) {
  if (status) status.dataset.i18n = key;
  window.dispatchEvent(new CustomEvent('mesh-public-auth-status', {detail: {key}}));
}

function clearResume() {
  try { takeResumeHint(authTransactionStorage(window)!); } catch { /* Storage is optional. */ }
}

function signedOut(message = 'account.authSignedOut') {
  reauthenticateTerminal = undefined;
  clearResume();
  if (message !== 'account.authFailed') window.MESH_PUBLIC_RUNNER_PAIRING_V1?.restoreScan?.();
  remotePane?.clear();
  interactiveRecovery?.remove(); interactiveRecovery = null;
  const page = interactivePage;
  interactivePage = null;
  try { page?.dispose(); } catch { /* The login lifetime still closes the channel. */ }
  lifetime.abort(); lifetime = new AbortController();
  if (expiry !== null) clearTimeout(expiry);
  expiry = null; token = null; bearerFetch = null;
  window.dispatchEvent(new Event('mesh-login-ended'));
  if (signIn) signIn.hidden = false;
  if (signOut) signOut.hidden = true;
  show(message);
  if (message === 'account.authExpired') window.dispatchEvent(new Event('mesh-account-expired'));
  if (interactiveClaimed) {
    if (message === 'account.authExpired') window.history.replaceState(null, '', new URL('./#sign-in-expired', window.location.href).href);
    window.location.reload();
  } // MeshUI.start owns one transport for this document.
}

function signedIn(access: PublicAccessToken) {
  lifetime.abort(); lifetime = new AbortController();
  token = access;
  bearerFetch = createPublicAccountBearerFetch(config!.issuer, () => token);
  if (signIn) signIn.hidden = true;
  if (signOut) signOut.hidden = false;
  let switching = false;
  let connected: AbortSignal | null = null;
  let replacement: AbortSignal | null = null;
  const currentLifetime = lifetime.signal;
  const hint = (() => {
    if (window.MESH_PUBLIC_RUNNER_PAIRING_V1?.hasScan?.()) { clearResume(); return null; }
    try { return takeResumeHint(authTransactionStorage(window)!); } catch { return null; }
  })();
  let resumePending = !!hint;
  let activeTarget: Parameters<typeof makeResumeHint> | undefined;
  let delayedRecovery: Parameters<typeof makeResumeHint> | undefined;
  let redirecting = false;
  let recoveryRedirect: AbortController | undefined;
  const remember = async (target: Parameters<typeof makeResumeHint>) => {
    try {
      const row = await makeResumeHint(...target);
      if (activeTarget === target && connected && !currentLifetime.aborted && !switching && !redirecting)
        saveResumeHint(authTransactionStorage(window)!, row);
    } catch { /* Keep the established terminal usable without tab storage. */ }
  };
  const reauthenticate = async (target: Parameters<typeof makeResumeHint>, recoveryDelay?: number) => {
    if (redirecting || currentLifetime.aborted || signIn?.disabled) return;
    const recovery = recoveryDelay === undefined ? undefined : new AbortController();
    recoveryRedirect = recovery;
    const pending = recovery ? AbortSignal.any([currentLifetime, recovery.signal]) : currentLifetime;
    redirecting = true;
    if (signIn) signIn.disabled = true;
    show('account.runnerReconnecting');
    try {
      if (recoveryDelay !== undefined) {
        // A failed peer is disposed synchronously after notifying us. Release
        // the dead transport now, keeping the page and its work guard alive.
        if (!switching) interactivePage!.suspendForSwitch!();
        if (recoveryDelay > 0) await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, recoveryDelay);
          pending.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, {once: true});
        });
        if (pending.aborted) return;
      }
      if (navigator.onLine === false) await waitForNetwork(window, pending);
      if (pending.aborted) return;
      const next = await makeResumeHint(...target);
      if (pending.aborted) return;
      const browser = authBrowser();
      await beginPublicAccountSignIn(config!, {...browser, beforeRedirect() {
        if (pending.aborted || !(recoveryDelay === undefined
            ? interactivePage?.canSwitch?.() : interactivePage?.canLeaveAfterLoss?.()))
          throw new Error('terminal_work_pending');
        saveResumeHint(browser.transactionStorage, next);
      }});
    } catch {
      if (pending.aborted) return;
      recoveryRedirect = undefined;
      redirecting = false;
      clearResume();
      expire();
      if (signIn) signIn.disabled = false;
      if (recoveryDelay === undefined && interactivePage?.canSwitch?.() === false) {
        show(token ? 'account.authSignedInRemote' : 'account.authTerminalOnly');
        return;
      }
      showInteractiveRecovery();
    }
  };
  // A resume hint only chooses a candidate. The bridge verifies the retained approval.
  const bridge = window.MESH_PUBLIC_RUNNER_PAIRING_V1;
  const chooser = window.MeshUI?.selectRunnerSession;
  const dedicatedInteractive = bridge?.enabled === true && bridge.interactiveMesh === true &&
    !!document.querySelector('meta[name="mesh-public-runner-app"][content="v1"]');
  show(dedicatedInteractive ? 'account.authSignedInRemote' : 'account.authSignedIn');
  if (bridge?.enabled === true && !bridge.interactiveMesh && section && !remotePane) {
    const host = document.createElement('section');
    host.id = 'account-remote-output';
    (section.parentElement ?? section).append(host);
    remotePane = mountVerifiedRemotePane(host, key => window.MeshI18n?.t?.(key) ?? key);
  }
  const pairedSelection: ReturnType<typeof createPublicPairedRunnerSelection> = bridge?.enabled === true && chooser && (!bridge.interactiveMesh || dedicatedInteractive)
    ? createPublicPairedRunnerSelection(bearerFetch, {
      ...bridge,
      async resolve(runner, account, signal, retainedOnly, automatic) {
        const resume = automatic && hint;
        const trusted = await bridge.resolve(runner, account, signal, retainedOnly || !!resume);
        if (resume && (!trusted?.retainedApproval || trusted.localQr || trusted.renewalStore ||
            !await sameResumeApproval(resume, runner, account, trusted.retainedApproval))) {
          return null;
        }
        return trusted;
      },
      networkLost(attempt) {
        if (!dedicatedInteractive || connected !== attempt || currentLifetime.aborted || switching) return;
        // Discovery owns the cooldown for both replacement and fresh sign-in.
        window.MeshUI?.resumeRunner?.(attempt);
      },
      canReturnToAccount: () => dedicatedInteractive && !interactiveClaimed && !currentLifetime.aborted,
      chooseSession: async (runner, sessions, signal, automatic) => {
        const target = automatic && hint ? await resumeTerminal(hint, sessions) : undefined;
        return signal.aborted ? null : chooser(runner, sessions, signal, target);
      },
      attachTransport: async (paired, runner, signal, account) => {
        const envelope = paired.connection.verifiedApprovalEnvelope;
        activeTarget = envelope ? [runner, account, envelope, paired.connection.session] : undefined;
        if (!dedicatedInteractive) {remotePane!.attach(paired, runner); return;}
        if ((interactiveClaimed && !switching) || !window.MeshUI?.start) throw new Error('public_runner_ui_unavailable');
        interactivePage = await startVerifiedPublicMesh(paired, runner, account, signal,
          options => {
            if ((interactiveClaimed && !switching) || signal.aborted) throw new Error('public_runner_ui_unavailable');
            interactiveClaimed = true;
            window.dispatchEvent(new Event('mesh-runner-starting'));
            signal.addEventListener('abort', () => {
              if (!redirecting && !switching && !currentLifetime.aborted && token) showInteractiveRecovery();
            }, {once: true});
            if (switching) {
              const page = interactivePage!;
              return page.replaceForSwitch!(options).then(() => { switching = false; replacement = null; return page; });
            }
            return window.MeshUI!.start!(options);
          }, () => {
            if (!signal.aborted) window.dispatchEvent(new Event('mesh-runner-awaiting-control'));
          });
      },
      followState: (runner, state, attemptSignal) => {
        if (redirecting) return;
        if (dedicatedInteractive && !currentLifetime.aborted) {
          if (state === 'connected' && !attemptSignal.aborted && interactivePage) {
            // A background tab can deliver the grant before its overdue expiry timer.
            if (connected !== attemptSignal && (!token || token.expiresAt <= Date.now())) {
              signedOut('account.authExpired');
              return;
            }
            connected = attemptSignal;
            if (activeTarget) void remember(activeTarget);
          } else if (connected === attemptSignal && state === 'failed') {
            clearResume();
            connected = null;
            if (!token && interactivePage) { signedOut('account.authExpired'); return; }
          }
        }
        window.dispatchEvent(new CustomEvent('mesh-runner-follow-state',
          {detail: {runner, state, attemptSignal}}));
        if (dedicatedInteractive && state === 'failed' && !pairedSelection.canRetry?.(attemptSignal)) showInteractiveRecovery();
      },
    }, currentLifetime, dedicatedInteractive && window.MESH_PUBLIC_RUNNER_V1_CONFIG?.enabled === true
      ? createPublicAccountRenewal(config!.issuer, () => currentLifetime.aborted ? null : token,
          window.MESH_PUBLIC_RUNNER_V1_CONFIG.browserRenewalV1 === true) : undefined)
    : createPublicAccountSelection(bearerFetch, undefined, currentLifetime);
  const selectRegistration: typeof pairedSelection = dedicatedInteractive
    ? Object.assign(async (runner: RemoteRegistration, signal: AbortSignal, automatic?: boolean) => {
      if (delayedRecovery) clearResume();
      delayedRecovery = undefined;
      // A new choice owns navigation even if it is later cancelled. The old
      // recovery may already be waiting for connectivity or computing PKCE.
      if (recoveryRedirect) {
        recoveryRedirect.abort();
        recoveryRedirect = undefined;
        redirecting = false;
        if (signIn) signIn.disabled = false;
        clearResume();
        if (!token || token.expiresAt <= Date.now()) {
          // A suspended terminal cannot be resumed with an expired sign-in.
          // Keep the sign-in action available even while the device is offline.
          token = null; bearerFetch = null;
          if (expiry !== null) clearTimeout(expiry);
          expiry = null;
          if (signIn) signIn.hidden = false;
          const discovery = document.querySelector<HTMLElement>('#account-remote-discovery');
          if (discovery) discovery.hidden = true;
          show('account.authExpired');
          return 'unavailable' as const;
        }
        show('account.authSignedInRemote');
      }
      if (switching) replacement = signal;
      if (switching) signal.addEventListener('abort', () => {
        if (replacement === signal && !currentLifetime.aborted && token) showInteractiveRecovery();
      }, {once: true});
      if (switching && navigator.onLine === false) {
        const stop = AbortSignal.any([signal, currentLifetime]);
        await waitForNetwork(window, stop);
        if (stop.aborted) return 'unavailable' as const;
      }
      const state = await pairedSelection(runner, signal, automatic);
      if (switching && state !== 'pending' && !currentLifetime.aborted) showInteractiveRecovery();
      if (state === 'unavailable' && !currentLifetime.aborted &&
          (!signal.aborted || pairedSelection.wasClaimed?.(signal))) showInteractiveRecovery();
      return state;
    }, {async resumeRegistration(rows: readonly RemoteRegistration[]) {
        if (!hint || !resumePending || currentLifetime.aborted) return;
        resumePending = false;
        return resumeRegistration(hint, rows);
      },
      canResumeSwitch: () => {
        if (redirecting) return 'redirecting' as const;
        if (!switching || currentLifetime.aborted || !interactivePage?.canLeaveAfterLoss?.()) {
          if (delayedRecovery) clearResume();
          delayedRecovery = undefined;
          return false;
        }
        // A background tab may deliver online before its overdue expiry timer.
        if (delayedRecovery && (!token || token.expiresAt <= Date.now() + 30_000)) {
          const target = delayedRecovery;
          delayedRecovery = undefined;
          void reauthenticate(target, 0);
          return 'redirecting' as const;
        }
        return true;
      },
      beginSwitch: (signal: AbortSignal, target?: ExactRunnerSession, recoveryDelay?: number) => {
        const page = interactivePage;
        if (!page?.canSwitch?.() || !page.suspendForSwitch || !page.replaceForSwitch ||
            currentLifetime.aborted || switching || redirecting || connected !== signal || signal.aborted) return false;
        // Switching needs a fresh coordinator selection. Keep the current terminal
        // intact until navigation and match the requested incarnation on return.
        // Zero is immediate network recovery. Only a manual switch lacks a delay.
        const manualOffline = recoveryDelay === undefined && navigator.onLine === false;
        if (target && activeTarget && (manualOffline || !token ||
            token.expiresAt <= Date.now() + 30_000 + (recoveryDelay ?? 0))) {
          const [runner, account, envelope] = activeTarget;
          void reauthenticate([runner, account, envelope, target], recoveryDelay);
          return false;
        }
        if (!token || token.expiresAt <= Date.now()) {
          window.dispatchEvent(new Event('mesh-account-expired'));
          return false;
        }
        if (!pairedSelection.beginSwitch?.(signal)) return false;
        // A discarded tab loses the in-memory cooldown. Keep the existing
        // navigation hint only while recovering this exact terminal. A new
        // selection consumes it before requesting a fresh connection.
        if (recoveryDelay === undefined || !target || !activeTarget ||
            target.name !== activeTarget[3].name || target.created !== activeTarget[3].created) clearResume();
        connected = null;
        switching = true;
        if (recoveryDelay !== undefined && target && activeTarget) {
          const [runner, account, envelope] = activeTarget;
          delayedRecovery = [runner, account, envelope, target];
        }
        page.suspendForSwitch();
        return true;
      }, wasClaimed: (signal: AbortSignal) => pairedSelection.wasClaimed?.(signal) ?? false})
    : pairedSelection;
  window.dispatchEvent(new CustomEvent('mesh-login-ready', {detail: {
    ...(window.MESH_PUBLIC_RUNNER_V1_CONFIG?.enabled === true &&
        window.MESH_PUBLIC_RUNNER_V1_CONFIG.runnerAttachmentV1 === true
      ? {attachmentAttempt: createAttachmentAttempt(config!.issuer,
          () => currentLifetime.aborted ? null : token, currentLifetime)} : {}),
    readDiscovery: async (signal: AbortSignal) => {
      const currentToken = token, currentFetch = bearerFetch;
      if (currentLifetime.aborted || !currentToken || currentToken.expiresAt <= Date.now() || !currentFetch)
        throw new Error('public_account_token_expired');
      const requestSignal = AbortSignal.any([signal, currentLifetime]);
      const response = await currentFetch('/discovery', {method: 'POST', body: null, signal: requestSignal});
      if (response.status === 401 && !requestSignal.aborted && !currentLifetime.aborted)
        signedOut('account.authExpired');
      return response;
    },
    selectRegistration,
  }}));
  // A verified terminal has its own runner-side lifetime. A bearer timeout
  // ends coordinator access only. Explicit logout and a 401 still close both.
  const expire = () => {
    if (currentLifetime.aborted || redirecting || !token) return;
    if (token.expiresAt > Date.now()) return;
    // The verified terminal was suspended before the cooldown. No replacement
    // has been selected yet. Resume through sign-in after the network returns.
    if (delayedRecovery && interactivePage?.canLeaveAfterLoss?.()) {
      const target = delayedRecovery;
      delayedRecovery = undefined;
      void reauthenticate(target, 0);
      return;
    }
    if (!connected || connected.aborted || !interactivePage || switching) {
      signedOut('account.authExpired');
      return;
    }
    token = null;
    bearerFetch = null;
    if (expiry !== null) clearTimeout(expiry);
    expiry = null;
    const discovery = document.querySelector<HTMLElement>('#account-remote-discovery');
    if (discovery) discovery.hidden = true;
    show('account.authTerminalOnly');
    if (signIn) signIn.hidden = false;
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) expire();
  }, {signal: currentLifetime});
  expiry = setTimeout(expire, Math.max(0, access.expiresAt - Date.now()));

  reauthenticateTerminal = () => {
    const target = activeTarget, attempt = connected;
    if (token || !dedicatedInteractive || !target || !attempt || attempt.aborted ||
        !interactivePage || switching || redirecting || currentLifetime.aborted) return false;
    const [runner, account] = target;
    const signal = AbortSignal.any([currentLifetime, attempt, AbortSignal.timeout(300_000)]);
    if (signIn) signIn.disabled = true;
    show('account.authStarting');
    // Keep the existing terminal lifetime and its draft. The replacement grant
    // belongs to this tab only after the issuer confirms the exact pairing.
    void reopenPublicAccountSignIn(config!, window, signal).then(async next => {
      const readNewGrant = createPublicAccountBearerFetch(config!.issuer, () => next);
      const actual = await readPublicPairingAccount(readNewGrant, runner,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
      signal.throwIfAborted();
      if (token || target !== activeTarget || attempt !== connected || switching || redirecting ||
          actual !== account || next.expiresAt <= Date.now()) throw new Error('public_account_reauth_mismatch');
      token = next;
      bearerFetch = createPublicAccountBearerFetch(config!.issuer, () => token);
      expiry = setTimeout(expire, next.expiresAt - Date.now());
      if (signIn) signIn.hidden = true;
      const discovery = document.querySelector<HTMLElement>('#account-remote-discovery');
      if (discovery) discovery.hidden = false;
      show('account.authSignedInRemote');
    }).catch(() => {
      if (!currentLifetime.aborted && attempt === connected && !attempt.aborted && !token)
        show('account.authReopenFailed');
    }).finally(() => {
      if (!currentLifetime.aborted && signIn) signIn.disabled = false;
    });
    return true;
  };
}

const hosted = document.querySelector('meta[name="mesh-account-host-module"]');

function beginCallback(): {isCallback: boolean; forwarded?: boolean; completion: Promise<PublicAccessToken> | null} {
  // Consume the bootstrap response once. Keep its URL local to this call while the
  // completion clears the pending transaction before its first network await.
  const callback = new URL(window.MESH_TAKE_PUBLIC_CALLBACK?.() ?? window.location.href);
  const fragment = new URLSearchParams(callback.hash.slice(1));
  const isCallback = Boolean(callback.hash && `${callback.origin}${callback.pathname}` === config?.redirectUri) ||
    ['code', 'state', 'iss', 'error'].some(key => callback.searchParams.has(key) || fragment.has(key));
  if (!isCallback || config?.enabled !== true || hosted) return {isCallback, completion: null};
  try {
    if (forwardPublicAccountReauthCallback(window, callback)) return {isCallback, forwarded: true, completion: null};
    return {isCallback, completion: completePublicAccountSignIn(config, authBrowser(callback.href))};
  }
  catch { return {isCallback, completion: null}; }
}
const {isCallback, forwarded, completion: callbackCompletion} = beginCallback();

// The account-hosted document owns its own login lifecycle; public bearer auth
// must never register on the same page or emit its sign-out event.
let validConfig = false;
if (config?.enabled === true && !hosted) {
  try { validatePublicAuthConfig(config); validConfig = true; } catch { /* Invalid config remains unavailable. */ }
}
if (validConfig && section && signIn && signOut && status) {
  document.body.classList.add('public-account-auth-enabled');
  section.hidden = false;
  signIn.hidden = isCallback;
  status.hidden = false;
  document.querySelectorAll<HTMLElement>('.account-remote-placeholder').forEach(element => { element.hidden = true; });
  const expired = !isCallback && window.location.hash === '#sign-in-expired';
  if (expired) window.history.replaceState(null, '', window.location.pathname);
  show(isCallback ? 'account.authCompleting' : expired ? 'account.authExpired' : 'account.authSignedOut');
  window.addEventListener('mesh-runner-ui-unavailable', () => {
    if (interactiveClaimed && token) showInteractiveRecovery();
    else if (interactivePage && !token) signedOut('account.authExpired');
  });
  const canLeaveForSignIn = () => (!token && interactivePage?.canLeaveAfterLoss?.()) ||
    interactivePage?.canSwitch?.() !== false;
  signIn.addEventListener('click', () => {
    if (signIn.disabled || reauthenticateTerminal?.() || !canLeaveForSignIn()) return;
    if (window.MESH_PUBLIC_RUNNER_PAIRING_V1?.hasScan?.()) clearResume();
    signIn.disabled = true;
    show('account.authStarting');
    void Promise.resolve().then(() => beginPublicAccountSignIn(config!,
      {...authBrowser(window.location.href, window.MESH_PUBLIC_RUNNER_PAIRING_V1?.takeScan?.()), beforeRedirect() {
        if (!canLeaveForSignIn()) throw new Error('terminal_work_pending');
      }}))
      .catch(() => { signIn.disabled = false; show('account.authFailed'); });
  });
  signOut.addEventListener('click', () => signedOut());
  // An OS-discarded tab has lost all in-memory access. Start a fresh account
  // transaction only for this top-level tab, never for a new link or scan.
  if (!isCallback && !hosted && !window.location.hash && !window.location.search &&
      window.top === window && window.MESH_PUBLIC_RUNNER_PAIRING_V1?.interactiveMesh &&
      !window.MESH_PUBLIC_RUNNER_PAIRING_V1.hasScan?.() &&
      ((document as Document & {wasDiscarded?: boolean}).wasDiscarded ||
        (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload')) {
    try {
      const store = authTransactionStorage(window)!;
      const previous = takeResumeHint(store);
      if (previous) {
        saveResumeHint(store, previous);
        if (navigator.onLine !== false) signIn.click();
        else {
          // A restored tab can load from cache while the issuer is unreachable.
          // Stay on the page until online, unless a manual attempt took over.
          show('account.runnerReconnecting');
          const resumeOnline = () => {
            show('account.authSignedOut');
            if (window.location.hash || window.location.search ||
                window.MESH_PUBLIC_RUNNER_PAIRING_V1?.hasScan?.()) return;
            try {
              const current = takeResumeHint(store);
              if (!current) return;
              saveResumeHint(store, current);
              if (current.scope === previous.scope && current.terminal === previous.terminal &&
                  current.runner === previous.runner && current.until === previous.until) signIn.click();
            } catch { /* Leave manual sign-in available if storage is unavailable. */ }
          };
          const automatic = new AbortController();
          const signal = AbortSignal.any([lifetime.signal, automatic.signal]);
          signIn.addEventListener('click', () => automatic.abort(), {once: true, signal, capture: true});
          whenOnline(window, signal, resumeOnline);
        }
      }
    } catch { /* An explicit sign-in remains available. */ }
  }
}

if (forwarded && !window.opener) show('account.authFailed');
if (isCallback && !forwarded && config?.enabled === true && !hosted) {
  if (callbackCompletion) {
    void callbackCompletion.then(signedIn, () => validConfig ? signedOut('account.authFailed') : show('account.authFailed'));
  } else if (validConfig) signedOut('account.authFailed');
  else show('account.authFailed');
}
