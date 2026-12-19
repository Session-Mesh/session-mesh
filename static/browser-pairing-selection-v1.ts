// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {parseLocalRunnerPairing} from './browser-local-pairing.ts';
import type {LocalRunnerPairing} from './browser-local-pairing.ts';
import {encodeBase64url32, parseSignedEnvelope, validPairingLabel} from './local-pairing-v1.ts';
import {connectPairedRunner} from './browser-runner-follow.ts';
import type {BrowserPairedFollowOptions, BrowserRunnerConnection, RunnerSelection, ScopedSignaling} from
  './browser-runner-follow.ts';

export type InvitationVerified = Readonly<{
  state: 'invitation_verified';
  account: string;
  registrationId: string;
  runnerId: string;
  localPairing: LocalRunnerPairing;
}>;
export type SelectionPending = Readonly<{
  state: 'selection_pending';
  invitation: InvitationVerified;
  selection: RunnerSelection;
}>;
export type PairingVerified = Readonly<{
  state: 'pairing_verified';
  connection: BrowserRunnerConnection;
  selection: RunnerSelection;
}>;
export type AccountRequest = (path: string, init: RequestInit) => Promise<Response>;

const printable = (value: string): boolean =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);
const selectionId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const localInvitations = new WeakSet<InvitationVerified>();
const localSelections = new WeakSet<SelectionPending>();

/** Local QR and explicitly chosen account/runner tuple, before any server selection or proof. */
export function verifyBrowserInvitation(account: string, registrationId: string,
  runnerId: string, localQr: string): InvitationVerified {
  if (!validPairingLabel(account) || !printable(registrationId) || !printable(runnerId))
    throw new TypeError('browser_invitation_invalid');
  const invitation = Object.freeze({state: 'invitation_verified' as const, account, registrationId, runnerId,
    localPairing: Object.freeze(parseLocalRunnerPairing(localQr))});
  localInvitations.add(invitation);
  return invitation;
}

/** Use only the approval checked against the locally pinned key and certificate. */
export function retainedSelection(account: string, registrationId: string, runnerId: string,
  key: string, source: string): InvitationVerified {
  const signed = parseSignedEnvelope(source);
  if (!validPairingLabel(account) || !printable(registrationId) || !printable(runnerId) ||
      signed.kind !== 'pairing_approval_v1' || signed.approval.account !== account ||
      signed.approval.registration !== registrationId || signed.approval.runner !== runnerId ||
      encodeBase64url32(signed.approval.runnerPublicKey) !== key)
    throw new TypeError('runner_pairing_approval_invalid');
  const invitation = Object.freeze({state: 'invitation_verified' as const, account, registrationId, runnerId,
    localPairing: Object.freeze({runnerPublicKey: key,
      pairingChallenge: encodeBase64url32(signed.approval.pairingChallenge)})});
  localInvitations.add(invitation);
  return invitation;
}

/** One explicit selection mutation. An uncertain reply is never replayed. */
export async function selectBrowserInvitation(invitation: InvitationVerified, request: AccountRequest,
  signal: AbortSignal): Promise<SelectionPending> {
  if (!localInvitations.has(invitation) || invitation?.state !== 'invitation_verified' ||
      !validPairingLabel(invitation.account) ||
      !printable(invitation.registrationId) || !printable(invitation.runnerId) || signal.aborted)
    throw new TypeError('browser_invitation_invalid');
  // Claim before the mutation: a lost response may have committed the selection.
  localInvitations.delete(invitation);
  const selection = await requestRunnerSelection(invitation, request, signal);
  const pending = Object.freeze({state: 'selection_pending' as const, invitation, selection});
  localSelections.add(pending);
  return pending;
}

// Selection is a rendezvous only. Neither this receipt nor a stored digest grants access.
export async function requestRunnerSelection(target: Pick<RunnerSelection, 'registrationId' | 'runnerId'>,
  request: AccountRequest, signal: AbortSignal): Promise<RunnerSelection> {
  const {registrationId, runnerId} = target;
  if (!printable(registrationId) || !printable(runnerId) || signal.aborted)
    throw new TypeError('browser_selection_invalid');
  const response = await request('/coordination/v1/select', {method: 'POST', signal,
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({registration_id: registrationId, runner_id: runnerId})});
  if (signal.aborted || response.status !== 201 || !response.body) throw new Error('browser_selection_unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 256) { await reader.cancel(); throw new Error('browser_selection_invalid'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (signal.aborted) throw new Error('browser_selection_unavailable');
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new Error('browser_selection_invalid'); }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).length !== 1 || !selectionId((data as Record<string, unknown>).id))
    throw new Error('browser_selection_invalid');
  return Object.freeze({id: (data as {id: string}).id, registrationId, runnerId});
}

/** Final state exists only after signed proof, ready, inventory and exact session selection. */
export async function connectBrowserSelection(pending: SelectionPending,
  options: Omit<BrowserPairedFollowOptions, 'pairing' | 'selection' | 'signaling' | 'protocol'>,
  signaling: (selection: RunnerSelection) => ScopedSignaling,
  retainedApproval?: string): Promise<PairingVerified> {
  if (!localSelections.has(pending) || pending?.state !== 'selection_pending' ||
      !selectionId(pending.selection?.id) ||
      pending.invitation?.state !== 'invitation_verified' ||
      pending.selection.registrationId !== pending.invitation.registrationId ||
      pending.selection.runnerId !== pending.invitation.runnerId) throw new TypeError('browser_selection_invalid');
  // An ID is one connection attempt, including a failed/uncertain one.
  localSelections.delete(pending);
  const connection = await connectPairedRunner({...options, protocol: 'inventory-v2',
    selection: pending.selection, signaling: signaling(pending.selection),
    pairing: {account: pending.invitation.account,
      runnerPublicKey: pending.invitation.localPairing.runnerPublicKey,
      pairingChallenge: pending.invitation.localPairing.pairingChallenge,
      ...(retainedApproval === undefined ? {} : {retainedApproval})}});
  return Object.freeze({state: 'pairing_verified', connection, selection: pending.selection});
}
