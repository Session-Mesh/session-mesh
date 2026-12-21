// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {RemoteRegistration, RemoteRunnerSelection} from './remote-runner-discovery.ts';
import type {ExactRunnerSession, ScopedRunnerRequest} from './runner-output-source.ts';
import type {PairingVerified} from './browser-pairing-selection-v1.ts';
import type {BrowserRunnerConnection} from './browser-runner-follow.ts';
import type {HostedRunnerCertificateStore} from './hosted-browser-certificate.ts';
import {createBrowserRenewal} from './browser-renewal-follow.ts';
import {requestRunnerSelection, retainedSelection, verifyBrowserInvitation, selectBrowserInvitation, connectBrowserSelection} from
  './browser-pairing-selection-v1.ts';
import {createPublicRunnerSignaling} from './public-runner-signaling-v1.ts';
import type {PublicAccountFetch} from './public-account-bearer.ts';
import {readPublicPairingAccount, PairingContextDisabled} from './public-pairing-context.ts';
import {parseLocalRunnerPairing} from './browser-local-pairing.ts';
import {claimOneUseRunnerInvitation} from './page-persistence.ts';

/** All fields must come from an explicitly approved local host bridge. No discovery field supplies proof. */
export type TrustedPublicPairing = Readonly<{
  renewalStore?: HostedRunnerCertificateStore;
  localQr?: string;
  pinnedKey?: string;
  browserCertificate: RTCCertificate;
  retainedApproval?: string;
  saveVerifiedApproval?: (envelope: string) => Promise<boolean>;
  rtcConfig?: RTCConfiguration;
  /** Explicit host opt-in after the local scoped runner provider has been qualified. */
  directScopedInventory?: true;
}>;
export type PublicPairedRunnerBridge = Readonly<{
  enabled: true;
  /** Only a dedicated hosted document may start the full UI after local control consent. */
  interactiveMesh?: true;
  resolve(runner: RemoteRegistration, pairingAccount: string, signal: AbortSignal, retainedOnly?: boolean, automatic?: boolean): Promise<TrustedPublicPairing | null>;
  chooseSession(runner: RemoteRegistration, sessions: readonly ExactRunnerSession[],
    signal: AbortSignal, automatic?: boolean): Promise<ExactRunnerSession | null>;
  attachTransport(paired: PairingVerified, runner: RemoteRegistration, signal: AbortSignal,
    pairingAccount: string): Promise<void> | void;
  /** A verified chooser can be abandoned before the page owns a transport. */
  canReturnToAccount?(): boolean;
  networkLost?(attempt: AbortSignal): void;
  followState(runner: RemoteRegistration, state: 'connected' | 'failed', attemptSignal: AbortSignal): void;
}>;

/** Native PTY inventory/output does not provide MeshUI HTTP DTOs. */
export const unsupportedScopedRequest: ScopedRunnerRequest = async () => {
  throw new TypeError('remote_scoped_request_unsupported');
};

// The QR challenge is local, one-use input. Retain only its digest across a page
// reload; a fresh runner invitation has a distinct challenge and remains usable.
async function claimLocalQr(source: string, signal: AbortSignal): Promise<boolean> {
  const parsed = parseLocalRunnerPairing(source);
  const bytes = new TextEncoder().encode(`${parsed.runnerPublicKey}:${parsed.pairingChallenge}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (signal.aborted) return false;
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return claimOneUseRunnerInvitation(typeof window === 'undefined' ? undefined : window, hex);
}

const supportedRtcConfig = (config?: RTCConfiguration): boolean => {
  if (!config) return true;
  if (config.iceTransportPolicy === 'relay') return false;
  return !(config.iceServers ?? []).some(server => {
    const urls = typeof server.urls === 'string' ? [server.urls] : server.urls;
    return urls.some(url => /^turns?:/i.test(url));
  });
};

/** One explicit click => one selection POST. Connection and UI attach follow signed proof asynchronously. */
export function createPublicPairedRunnerSelection(fetcher: PublicAccountFetch,
  bridge: PublicPairedRunnerBridge | undefined, lifetime: AbortSignal,
  renewal?: Parameters<typeof createBrowserRenewal>[5]): RemoteRunnerSelection {
  let attached: BrowserRunnerConnection | null = null;
  let attachedSignal: AbortSignal | null = null;
  type Scope = {runner: RemoteRegistration; account: string; envelope: string};
  let switchScope: Scope | null = null, currentScope: Scope | null = null;
  let interactiveInFlight = false;
  let interactiveConsumed = false;
  const retryable = new WeakSet<AbortSignal>();
  const claimedAttempts = new WeakSet<AbortSignal>();
  const report = (runner: RemoteRegistration, state: 'connected' | 'failed', signal: AbortSignal) => {
    try { bridge?.followState(runner, state, signal); }
    catch { /* A host callback cannot create an unhandled pairing task or retain a failed connection. */ }
  };
  lifetime.addEventListener('abort', () => { attached?.close(); attached = null; }, {once: true});
  const select: RemoteRunnerSelection = async (runner, attemptSignal, automatic) => {
    if (!bridge?.enabled) return 'unpaired';
    if (lifetime.aborted || attemptSignal.aborted) return 'unavailable';
    if (bridge.interactiveMesh === true) {
      if (interactiveInFlight || interactiveConsumed) return 'unavailable';
      interactiveInFlight = true;
    }
    try {
    const linked = AbortSignal.any([lifetime, attemptSignal]);
    let account: string;
    try { account = await readPublicPairingAccount(fetcher, runner, linked); }
    catch (error) { return error instanceof PairingContextDisabled ? 'unpaired' : 'unavailable'; }
    if (linked.aborted) return 'unavailable';
    const replacing = switchScope;
    if (replacing && (account !== replacing.account || runner.runnerId !== replacing.runner.runnerId ||
        runner.registrationId !== replacing.runner.registrationId)) return 'unavailable';
    let trusted: TrustedPublicPairing | null;
    try { trusted = await bridge.resolve(runner, account, linked, !!replacing, automatic); }
    catch { return 'unavailable'; }
    if (linked.aborted || !trusted) return linked.aborted ? 'unavailable' : 'unpaired';
    if (replacing && (trusted.retainedApproval !== replacing.envelope || trusted.localQr || trusted.renewalStore)) return 'unpaired';
    if (!trusted.browserCertificate || !supportedRtcConfig(trusted.rtcConfig) ||
        (bridge.interactiveMesh === true && trusted.directScopedInventory !== true)) return 'unpaired';
    let invitation;
    try {
      if (trusted.renewalStore) {
        if (!renewal || !bridge.interactiveMesh || trusted.localQr !== undefined ||
            trusted.retainedApproval || trusted.pinnedKey || trusted.saveVerifiedApproval ||
            !await trusted.renewalStore.renewalDigest() || linked.aborted) return 'unpaired';
      } else if (trusted.localQr !== undefined) {
        invitation = verifyBrowserInvitation(account, runner.registrationId, runner.runnerId, trusted.localQr);
        try { if (!await claimLocalQr(trusted.localQr, linked)) return 'unavailable'; }
        catch { return 'unavailable'; }
      } else {
        if (!trusted.pinnedKey || !trusted.retainedApproval) return 'unpaired';
        invitation = retainedSelection(account, runner.registrationId, runner.runnerId,
          trusted.pinnedKey, trusted.retainedApproval);
      }
    } catch { return 'unpaired'; }
    // The local invitation is claimed before the POST. A missing reply may have committed it.
    claimedAttempts.add(attemptSignal);
    if (bridge.interactiveMesh === true) interactiveConsumed = true;
    // Only the verified inventory can release this attempt. A failed POST or
    // an uncertain proof still consumes it. Never replay a selection or QR.
    let verifiedInventory = false;
    const release = () => {
      if (!verifiedInventory || lifetime.aborted || !bridge.canReturnToAccount?.()) return;
      verifiedInventory = false;
      retryable.add(attemptSignal);
      interactiveConsumed = false;
    };
    const options = {
      selectSession: (sessions: readonly ExactRunnerSession[], signal: AbortSignal) => {
        if (bridge.interactiveMesh && !linked.aborted && !signal.aborted) {
          verifiedInventory = true;
          attemptSignal.addEventListener('abort', release, {once: true});
        }
        return bridge.chooseSession(runner, sessions, signal, automatic);
      },
      requestScoped: unsupportedScopedRequest,
      directScopedInventory: trusted.directScopedInventory === true,
      ...(trusted.rtcConfig ? {rtcConfig: trusted.rtcConfig} : {}),
    };
    let following: Promise<PairingVerified>;
    try {
      if (trusted.renewalStore && renewal) {
        const selection = await requestRunnerSelection(runner, fetcher, linked);
        if (linked.aborted) return 'unavailable';
        const start = createBrowserRenewal({...selection, admitted: true}, linked, trusted.renewalStore,
          options, target => createPublicRunnerSignaling(fetcher, target), renewal);
        if (!start) return 'unavailable';
        following = start().then(connection => ({state: 'pairing_verified' as const, connection, selection}));
      } else {
        if (!invitation) return 'unpaired';
        const pending = await selectBrowserInvitation(invitation, fetcher, linked);
        if (linked.aborted) return 'unavailable';
        following = connectBrowserSelection(pending, {...options,
          ...(trusted.saveVerifiedApproval ? {saveVerifiedApproval: trusted.saveVerifiedApproval} : {}),
          browserCertificate: trusted.browserCertificate,
          signal: linked}, selection => createPublicRunnerSignaling(fetcher, selection), trusted.retainedApproval);
      }
    } catch { return 'unavailable'; }
    void following.then(async paired => {
      const connection = paired.connection;
      if (linked.aborted) { connection.close(); return; }
      try {
        await bridge.attachTransport(paired, runner, linked, account);
        if (linked.aborted) { connection.close(); return; }
        const previous = attached;
        attached = null;
        previous?.close();
        attached = connection;
        attachedSignal = attemptSignal;
        currentScope = connection.verifiedApprovalEnvelope
          ? {runner, account, envelope: connection.verifiedApprovalEnvelope} : null;
        switchScope = null;
        connection.transport.onUnavailable(() => {
          if (attached !== connection || lifetime.aborted) return;
          attached = null;
          report(runner, 'failed', attemptSignal);
        });
        report(runner, 'connected', attemptSignal);
        if (currentScope && bridge.interactiveMesh && connection.networkLoss) {
          const recover = () => {
            if (attached === connection && !linked.aborted) bridge.networkLost?.(attemptSignal);
          };
          if (connection.networkLoss.aborted) recover();
          else connection.networkLoss.addEventListener('abort', recover, {once: true, signal: linked});
        }
      } catch {
        if (attached === connection) attached = null;
        connection.close();
        release();
        if (!linked.aborted) report(runner, 'failed', attemptSignal);
      }
    }).catch(() => {
      release();
      if (!linked.aborted) report(runner, 'failed', attemptSignal);
    });
    return 'pending';
    } finally { interactiveInFlight = false; }
  };
  if (bridge?.interactiveMesh) select.beginSwitch = signal => {
    if (lifetime.aborted || signal.aborted || signal !== attachedSignal || !attached || !currentScope ||
        interactiveInFlight || switchScope) return false;
    switchScope = currentScope;
    attached = null;
    attachedSignal = null;
    interactiveConsumed = false;
    return true;
  };
  select.canRetry = signal => retryable.has(signal);
  select.wasClaimed = signal => claimedAttempts.has(signal);
  return select;
}
