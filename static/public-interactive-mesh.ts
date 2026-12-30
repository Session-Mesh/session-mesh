// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {PairingVerified} from './browser-pairing-selection-v1.ts';
import type {RemoteRegistration} from './remote-runner-discovery.ts';
import type {MeshTransport} from './transport-contract.ts';
import {prepareInteractiveRunnerTransport} from './runner-interactive-transport.ts';

type Options = Readonly<{transport: MeshTransport; storagePrefix: string; unauthenticated: null}>;
export type Started = Readonly<{dispose(): void; canSwitch?(recoverPhoneDraft?: boolean): boolean; canLeaveAfterLoss?(): boolean;
  savedDraftTarget?(): Readonly<{name: string; created: number}> | null;
  offerExpiredDraft?(target: Readonly<{name: string; created: number}>, lostTransport?: boolean): void;
  canResumeDraft?(target: Readonly<{name: string; created: number}>): boolean;
  suspendForSwitch?(): void; replaceForSwitch?(options: Options): Promise<void>}>;
type Start = (options: Options) => Promise<Started>;
const ACCOUNT_ID = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const identifier = (value: string): boolean => typeof value === 'string' &&
  /^[\x21-\x7e]{1,128}$/.test(value);

/** A stable browser namespace for one opaque account and exact runner registration. */
export async function publicRunnerStoragePrefix(account: string, runner: RemoteRegistration): Promise<string> {
  if (!ACCOUNT_ID.test(account) || !identifier(runner?.registrationId) || !identifier(runner?.runnerId))
    throw new TypeError('public_runner_storage_scope_invalid');
  const encoded = new TextEncoder().encode(`${account}\0${runner.registrationId}\0${runner.runnerId}`);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded));
  return `remote_${btoa(String.fromCharCode(...hash)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** Start the existing Mesh UI only after signed pairing, history and separate input consent. */
export async function startVerifiedPublicMesh(paired: PairingVerified, runner: RemoteRegistration,
  account: string, signal: AbortSignal, start: Start, awaitingControl?: () => void): Promise<Started> {
  if (signal.aborted || paired?.state !== 'pairing_verified' ||
      paired.selection.registrationId !== runner.registrationId ||
      paired.selection.runnerId !== runner.runnerId)
    throw new TypeError('public_runner_ui_scope_invalid');
  const storagePrefix = await publicRunnerStoragePrefix(account, runner);
  if (signal.aborted) throw new Error('public_runner_ui_aborted');
  const transport = await prepareInteractiveRunnerTransport(paired.connection, signal, awaitingControl);
  try {
    if (signal.aborted) throw new Error('public_runner_ui_aborted');
    const page = await start({transport, storagePrefix, unauthenticated: null});
    if (signal.aborted) {page.dispose(); throw new Error('public_runner_ui_aborted');}
    return page;
  } catch (error) {transport.dispose(); throw error;}
}
