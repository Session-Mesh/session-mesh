// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {X509Certificate} from 'node:crypto';
import {runnerEndpoints} from './runner-renewal-client.ts';
import {beginSelectionRenewal} from './renewal-lab-exchange.ts';
type RenewalConfirmation = Awaited<ReturnType<ReturnType<typeof beginSelectionRenewal>['answer']>>;
import {distinctInvites, waitForNetwork, serveConnections, issueCredential, machineIdentity} from './runner-credential.ts';
import {readFile} from 'node:fs/promises';
import {connect, type Socket} from 'node:net';
import {PtyFrameReader, type PtyFrame} from './frame-reader.ts';
import {createInventoryEnvelope, MAX_INVENTORY_ITEMS, parseAllowedSessions,
  parseLocalInventory, parseSelection, type SessionIdentity} from './managed-inventory.ts';
import {abandonedChannel, sendBounded, closeDataChannelGracefully, completedManagedObservation, completedObservationAbort, watchPeerLoss} from './channel-lifecycle.ts';
import {dirname, isAbsolute, resolve} from 'node:path';
import {createRunnerCoordination} from '../../static/runner-coordination-client.ts';
import {candidateToSignal, descriptionToSdp, parseSignalMessage, sdpToDescription, signalToCandidate} from '../../static/runner-signaling-v1.ts';
import {createRemoteCandidateGuard, MAX_REMOTE_CANDIDATES,
  validatePrivateCandidateCidrs} from '../../static/runner-candidate-policy.ts';
import {resolveManagedRemoteFingerprint} from '../../static/runner-peer-pin.ts';
import {decodeBase64url32, parseSignedEnvelope} from '../../static/local-pairing-v1.ts';
import {ownerSessionCurrent} from './owner-session-file.ts';
import {createLocalPairingProvider} from './local-pairing-provider.ts';
import type {LocalPairingProvider, LocalPairingAuthorizationRequest, LocalPairingDecision} from './local-pairing-provider.ts';
import {observeApprovedBrowserCertificate, type ObservedBrowserCertificate} from './managed-v1-peer.ts';
import {completeManagedV1Pairing} from './managed-v1-pairing.ts';
import {managedDiagnosticCode} from './managed-diagnostic.ts';
import {ownerProjection, requireOwnerObservation, ownerMenuSnapshot, selectManagedV1Session, selectOwnerSession} from './managed-v1-selection.ts';
import {openForegroundPairingConsole, supervisePairingConsole} from './managed-v1-console.ts';
import {approvalDigest} from '../../static/browser-renewal-v1.ts';
import {ownerTerminalDeadline, ownerControlAllowed, ownerDocumentAuthority, ManagedV1ConsentGate, type PreConsentAttempt} from './managed-v1-consent.ts';
import {selectedDocuments} from './managed-v1-documents.ts';
import {UPLOAD_PROTOCOL} from '../../static/runner-upload-v3.ts';
import {DOCUMENT_PROTOCOL} from '../../static/runner-document-v3.ts';
import {installManagedV1Answer} from './managed-v1-answer-install.ts';
import {resolveAllowedCandidate} from './mdns-candidate.ts';
import {startManagedV1Interactive} from './managed-v1-interactive.ts';
import {createScopedSessionClient, type DocumentAuthority} from './scoped-session-client.ts';
import {createManagedV1ScopedControl} from './managed-v1-scoped-control.ts';
import type {PairingReadyHandoff} from './managed-v1-proof.ts';
import en from '../../static/i18n/en.json' with {type: 'json'};
import fr from '../../static/i18n/fr.json' with {type: 'json'};
import {
  HashAlgorithm, RTCCertificate, RTCPeerConnection, SignatureAlgorithm,
  type RTCDataChannel, type RTCIceServer, type RTCSessionDescriptionInit,
} from 'werift';

const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_SIGNAL_BYTES = 256 * 1024;
const MAX_CONTROL_FRAME_BYTES = 256 * 1024;
const MAX_DATA_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_PTY_BYTES = MAX_DATA_FRAME_BYTES + MAX_CONTROL_FRAME_BYTES + 64 * 1024;
const PAUSE_PTY_AT_BYTES = MAX_DATA_FRAME_BYTES + MAX_CONTROL_FRAME_BYTES;
const HISTORY_END_FRAME = '{"t":"history_end"}';

type RunnerConfig = {
  version: 1;
  name: string;
  created: number;
  socketPath: string;
  localFingerprint: string;
  remoteFingerprint: string;
  certificatePath: string;
  privateKeyPath: string;
  iceServers?: RTCIceServer[];
};

type ManagedConfig = Omit<RunnerConfig, 'name' | 'created' | 'remoteFingerprint'> & {
  remoteFingerprint?: string;
  url: string;
  bearer: string | ReturnType<typeof machineIdentity>;
  runnerId: string;
  registrationId: string;
  allowedPrivateCidrs: readonly string[];
  allowedSessions: readonly {name: string; created: number}[];
  pairingV1?: Readonly<{account: string; statePath: string}>;
  interactiveV1?: boolean;
  ownerControlV1?: string;
  ownerWorkspaceV1?: string;
  ownerSessionsFileV1?: string;
  ownerDocumentsV1?: string;
  ownerUploadsV1?: string;
  browserRenewalV1?: boolean;
  scopedLocalV1?: Readonly<{socketPath: string; clientId: string; secret: string}>;
};

type ManagedV1Context = Readonly<{
  progress: (phase: import('./runner-display.ts').Phase, value?: string) => void;
  provider: LocalPairingProvider;
  signal: AbortSignal;
  foreground: boolean;
  resetConnection: () => void;
  setObserved: (value: ObservedBrowserCertificate) => void;
  preConsent: (attempt: PreConsentAttempt) => Promise<void>;
  authorize: (request: LocalPairingAuthorizationRequest, selection: string,
    answerSdp: string, attemptNonce: Uint8Array,
    renew?: RenewalConfirmation) => Promise<LocalPairingDecision | null>;
  confirmInteractive: (request: Readonly<{name: string; created: number;
    browserFingerprint: Uint8Array}>, signal: AbortSignal) => Promise<boolean>;
}>;

let managedPhase = 'config';
function fail(code: string): never {
  throw new Error(code);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_object');
  return value as Record<string, unknown>;
}

function pin(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[\da-f]{2}:){31}[\da-f]{2}$/i.test(value)) fail('invalid_sha256_fingerprint');
  return value.replaceAll(':', '').toUpperCase();
}

function sdpFingerprint(sdp: string): string {
  if (Buffer.byteLength(sdp, 'utf8') > MAX_SIGNAL_BYTES) fail('sdp_too_large');
  const rows = sdp.split(/\r\n|\n|\r/).filter(row => row.toLowerCase().startsWith('a=fingerprint:'));
  if (rows.length === 0) fail('sdp_fingerprint_missing');
  const fingerprints = rows.map(row => {
    const [algorithm, value, ...extra] = row.slice(row.indexOf(':') + 1).trim().split(/\s+/);
    if (algorithm?.toLowerCase() !== 'sha-256' || extra.length !== 0) fail('sdp_fingerprint_unsupported');
    return pin(value);
  });
  if (new Set(fingerprints).size !== 1) fail('sdp_fingerprint_conflict');
  return fingerprints[0]!;
}

function verifyRemoteSdp(description: RTCSessionDescriptionInit, expected: string): void {
  if (description.type !== 'offer' || typeof description.sdp !== 'string') fail('invalid_offer');
  if (sdpFingerprint(description.sdp) !== expected) fail('remote_fingerprint_mismatch');
}

function encodeFrame(kind: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(kind, 0, 'latin1');
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

async function connectedSocket(path: string): Promise<Socket> {
  const socket = connect(path);
  await new Promise<void>((resolveConnect, reject) => {
    socket.once('connect', resolveConnect);
    socket.once('error', reject);
  });
  return socket;
}

async function sendSocket(socket: Socket, data: Buffer): Promise<void> {
  if (socket.destroyed) fail('pty_socket_closed');
  if (!socket.write(data)) await new Promise<void>((resolveDrain, reject) => {
    socket.once('drain', resolveDrain);
    socket.once('error', reject);
  });
}

async function waitDataChannelOpen(channel: RTCDataChannel): Promise<void> {
  if (channel.readyState === 'open') return;
  if (channel.readyState !== 'connecting') fail('data_channel_unavailable');
  await new Promise<void>((resolveOpen, reject) => {
    const timeout = setTimeout(() => reject(new Error('data_channel_open_timeout')), 30_000);
    channel.onopen = () => { clearTimeout(timeout); resolveOpen(); };
    channel.onclose = () => { clearTimeout(timeout); reject(new Error('data_channel_closed')); };
  });
}

async function sendHistoryEnd(channel: RTCDataChannel, marker = HISTORY_END_FRAME): Promise<void> {
  if (channel.readyState !== 'open') fail('data_channel_unavailable');
  channel.send(marker);
}

async function observe(config: Pick<RunnerConfig, 'name' | 'created' | 'socketPath'>, channel: RTCDataChannel,
  historyMarker = HISTORY_END_FRAME, managed = false, signal?: AbortSignal, onHistorySent?: () => void,
  checkOwner?: () => Promise<void>): Promise<void> {
  const socket = await connectedSocket(config.socketPath);
  let channelClosed = false, historySent = false;
  let onChannelClose: (() => void) | null = null;
  let unbindAbort: (() => void) | null = null;
  try {
    const reader = new PtyFrameReader(socket, {controlFrameBytes: MAX_CONTROL_FRAME_BYTES,
      dataFrameBytes: MAX_DATA_FRAME_BYTES, bufferedBytes: MAX_BUFFERED_PTY_BYTES,
      pauseAtBytes: PAUSE_PTY_AT_BYTES});
    if (signal) unbindAbort = reader.bindAbort(signal);
    if (signal?.aborted) throw new Error('managed_console_closed');
    onChannelClose = () => {
      channelClosed = true;
      reader.abort(new Error('data_channel_closed'));
    };
    channel.addEventListener('close', onChannelClose);
    const next = (): Promise<PtyFrame> => reader.next();
    const request = Buffer.from(JSON.stringify({op: 'observe', name: config.name, created: config.created, replay: 'snapshot'}));
    if (checkOwner) {
      await checkOwner();
      reader.throwIfFailed();
    }
    await sendSocket(socket, encodeFrame('C', request));
    const control = await next();
    if (control.kind !== 'C') fail('pty_observe_reply_invalid');
    let response: Record<string, unknown>;
    try { response = asObject(JSON.parse(control.payload.toString('utf8'))); }
    catch { return fail('pty_observe_reply_invalid'); }
    if (response.ok !== true || response.created !== config.created) fail('session_incarnation_unavailable');
    const replayBytes = response.replay_bytes;
    if (!Number.isSafeInteger(replayBytes) || (replayBytes as number) < 0 || (replayBytes as number) > MAX_DATA_FRAME_BYTES) {
      fail('pty_replay_size_invalid');
    }
    if ((replayBytes as number) > 0) {
      const replay = await next();
      if (replay.kind !== 'D' || replay.payload.length !== replayBytes) fail('pty_replay_invalid');
      await sendBounded(channel, replay.payload, reader, checkOwner);
    }
    if (checkOwner) {
      await checkOwner();
      reader.throwIfFailed();
    }
    await sendHistoryEnd(channel, historyMarker);
    historySent = true;
    onHistorySent?.();
    for (;;) {
      const frame = await next();
      if (frame.kind === 'D') await sendBounded(channel, frame.payload, reader);
      else if (frame.kind === 'X') return;
      else fail('pty_output_frame_invalid');
    }
  } catch (error) {
    if (completedObservationAbort(signal, error, historySent)) return;
    if (managed && completedManagedObservation(error, channelClosed, historySent)) return;
    throw error;
  } finally {
    unbindAbort?.();
    if (onChannelClose) channel.removeEventListener('close', onChannelClose);
    socket.destroy();
  }
}

async function localInventory(socketPath: string): Promise<SessionIdentity[]> {
  let socket: Socket;
  try { socket = await connectedSocket(socketPath); }
  catch { fail('pty_inventory_connect_failed'); }
  try {
    const reader = new PtyFrameReader(socket, {controlFrameBytes: 1024 * 1024, dataFrameBytes: 1,
      bufferedBytes: 1024 * 1024 + 5, pauseAtBytes: 1024 * 1024});
    const body = Buffer.from('{"op":"list"}'), head = Buffer.alloc(5);
    head.write('C', 0, 'latin1'); head.writeUInt32BE(body.length, 1);
    try { await sendSocket(socket, Buffer.concat([head, body])); }
    catch { fail('pty_inventory_send_failed'); }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let frame: PtyFrame;
    try {
      frame = await Promise.race([reader.next(), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('pty_inventory_timeout')), 3000);
      })]);
    } catch (error) {
      if (error instanceof Error && error.message === 'pty_inventory_timeout') throw error;
      fail('pty_inventory_read_failed');
    } finally { if (timeout) clearTimeout(timeout); }
    if (frame.kind !== 'C') fail('pty_inventory_reply_invalid');
    let rows: unknown;
    try { rows = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(frame.payload)); }
    catch { return fail('pty_inventory_reply_invalid'); }
    return parseLocalInventory(rows);
  } finally { socket.destroy(); }
}

async function waitForSelection(channel: RTCDataChannel, sessions: readonly SessionIdentity[]): Promise<SessionIdentity> {
  if (channel.readyState !== 'open') fail('data_channel_unavailable');
  channel.onmessage = null;
  const envelope = createInventoryEnvelope(sessions);
  try { channel.send(envelope); }
  catch { fail('session_inventory_channel_send_failed'); }
  return await new Promise<SessionIdentity>((resolveSelection, rejectSelection) => {
    const timer = setTimeout(() => rejectSelection(new Error('session_selection_timeout')), 60_000);
    const finish = (error?: Error, selected?: SessionIdentity) => {
      clearTimeout(timer);
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClose);
      if (error) rejectSelection(error); else resolveSelection(selected!);
    };
    const onClose = () => finish(new Error('data_channel_closed'));
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string' || Buffer.byteLength(event.data, 'utf8') > 1024) {
        finish(new Error('session_selection_invalid')); return;
      }
      let selected: SessionIdentity | null;
      try { selected = parseSelection(JSON.parse(event.data), sessions); }
      catch { selected = null; }
      if (!selected) {
        finish(new Error('session_selection_invalid')); return;
      }
      finish(undefined, selected);
    };
    channel.addEventListener('message', onMessage, {once: true});
    channel.addEventListener('close', onClose, {once: true});
  });
}

async function observeManaged(config: ManagedConfig, channel: RTCDataChannel,
  ready?: PairingReadyHandoff, interactive?: Readonly<{signal: AbortSignal;
    documentAuthority?: DocumentAuthority;
    browserFingerprint: Uint8Array;
    confirm: ManagedV1Context['confirmInteractive'] }>, signal?: AbortSignal, progress?: ManagedV1Context['progress'],
  onHistorySent?: () => void): Promise<void> {
  managedPhase = 'inventory_read';
  const current = await localInventory(config.socketPath);
  const authorized = current.filter(session => config.allowedSessions.some(allowed =>
    allowed.name === session.name && allowed.created === session.created));
  managedPhase = 'selection';
  let selected: SessionIdentity;
  let checkOwner: (() => Promise<void>) | undefined;
  const file = config.ownerSessionsFileV1;
  if (file) {
    const local = config.scopedLocalV1, approval = config.ownerControlV1;
    if (!local || !approval || !ready) return fail('managed_config_invalid');
    const listed = ownerProjection(local, signal);
    selected = await selectOwnerSession(channel, ready, authorized, {
      listed,
      allowed: () => ownerMenuSnapshot(file, approval, ready),
      live: () => localInventory(config.socketPath),
    }, signal, config.ownerWorkspaceV1);
    checkOwner = () => requireOwnerObservation(channel, ready,
      () => listed(selected), file, approval, selected, signal);
  } else {
    selected = ready ? await selectManagedV1Session(channel, ready, authorized, undefined, signal, config.ownerWorkspaceV1) :
      await waitForSelection(channel, authorized);
    if (!ready) channel.onmessage = () => channel.close();
    // Check the exact incarnation again immediately before attaching to its PTY.
    managedPhase = 'inventory_recheck';
    const fresh = await localInventory(config.socketPath);
    if (!fresh.some(session => session.name === selected.name && session.created === selected.created) ||
        !config.allowedSessions.some(allowed => allowed.name === selected.name && allowed.created === selected.created))
      fail('session_incarnation_unavailable');
  }
  progress?.('viewing', selected.name);
  managedPhase = 'observe';
  const scoped = interactive && ready && config.scopedLocalV1 ?
    createManagedV1ScopedControl(channel, selected,
      createScopedSessionClient(config.scopedLocalV1.socketPath, config.scopedLocalV1),
      interactive.signal) : null;
  const control = interactive && ready && (config.interactiveV1 || scoped) ?
    startManagedV1Interactive({channel, selected, socketPath: config.socketPath,
      browserFingerprint: interactive.browserFingerprint, signal: interactive.signal,
      ...(checkOwner ? {checkOwner} : {}),
      onGranted: () => progress?.('control'), confirm: interactive.confirm, allowInteractive: config.interactiveV1 === true,
      ...(interactive.documentAuthority && config.scopedLocalV1 && config.ownerUploadsV1 ? {uploads: {
        current: async signal => await interactive.documentAuthority!(selected, signal) === config.ownerUploadsV1,
        begin: (name, size, signal) => createScopedSessionClient(config.scopedLocalV1!.socketPath, config.scopedLocalV1!)
          .beginUpload(selected, config.ownerUploadsV1!, name, size, signal),
      }} : {}),
      ...(interactive.documentAuthority && config.scopedLocalV1 ? {documents: selectedDocuments(selected,
        createScopedSessionClient(config.scopedLocalV1.socketPath, config.scopedLocalV1),
        interactive.documentAuthority)} : {}),
      ...(scoped ? {scoped} : {})}) : null;
  try { await observe({...config, name: selected.name, created: selected.created},
    channel, '{"v":2,"t":"history_end"}', true, signal, () => {
      onHistorySent?.();
      control?.historyReady();
    }, checkOwner); }
  finally { control?.close(); }
}

async function readLine(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  stream.setEncoding('utf8');
  let buffer = '';
  for await (const chunk of stream) {
    buffer += String(chunk);
    if (Buffer.byteLength(buffer, 'utf8') > maxBytes) fail('signal_too_large');
    const newline = buffer.indexOf('\n');
    if (newline >= 0) {
      if (buffer.slice(newline + 1).trim() !== '') fail('multiple_signal_messages');
      return buffer.slice(0, newline).trimEnd();
    }
  }
  if (buffer.length > 0) return buffer.trimEnd();
  fail('signal_missing');
}

async function loadConfig(configPath: string): Promise<RunnerConfig> {
  const absolute = resolve(configPath);
  const bytes = await readFile(absolute);
  if (bytes.length > MAX_CONFIG_BYTES) fail('config_too_large');
  const value = asObject(JSON.parse(bytes.toString('utf8')));
  const allowed = new Set(['version', 'name', 'created', 'socketPath', 'localFingerprint', 'remoteFingerprint',
    'certificatePath', 'privateKeyPath', 'iceServers']);
  if (Object.keys(value).some(key => !allowed.has(key)) || value.version !== 1) fail('config_invalid');
  if (typeof value.name !== 'string' || value.name.length === 0 || Buffer.byteLength(value.name) > 128) fail('config_invalid');
  if (typeof value.created !== 'number' || !Number.isFinite(value.created) || value.created <= 0) fail('config_invalid');
  if (typeof value.socketPath !== 'string' || !isAbsolute(value.socketPath) || Buffer.byteLength(value.socketPath) > 1024) fail('config_invalid');
  if (typeof value.certificatePath !== 'string' || typeof value.privateKeyPath !== 'string') fail('config_invalid');
  if (value.iceServers !== undefined && !Array.isArray(value.iceServers)) fail('config_invalid');
  return {
    version: 1,
    name: value.name,
    created: value.created,
    socketPath: value.socketPath,
    localFingerprint: pin(value.localFingerprint),
    remoteFingerprint: pin(value.remoteFingerprint),
    certificatePath: resolve(dirname(absolute), value.certificatePath),
    privateKeyPath: resolve(dirname(absolute), value.privateKeyPath),
    ...(value.iceServers !== undefined ? {iceServers: value.iceServers as RTCIceServer[]} : {}),
  };
}

function managedConfig(value: unknown, v1 = false): ManagedConfig {
  const row = asObject(value);
  const allowed = new Set(['version', 'url', 'bearer', 'runnerId', 'registrationId',
    'socketPath', 'localFingerprint', 'remoteFingerprint', 'certificatePath', 'privateKeyPath', 'iceServers',
    'allowedPrivateCidrs', 'allowedSessions']);
  if (v1) allowed.add('browserRenewalV1');
  if (v1) allowed.add('machineIdentityV1');
  if (v1) allowed.add('pairingV1');
  if (v1) allowed.add('interactiveV1');
  if (v1) allowed.add('ownerControlV1');
  if (v1) allowed.add('ownerWorkspaceV1');
  if (v1) allowed.add('ownerSessionsFileV1');
  if (v1) allowed.add('ownerDocumentsV1');
  if (v1) allowed.add('ownerUploadsV1');
  if (v1) allowed.add('scopedLocalV1');
  if (Object.keys(row).some(key => !allowed.has(key)) || row.version !== 1) fail('managed_config_invalid');
  const id = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const machine = v1 && Object.hasOwn(row, 'machineIdentityV1');
  if (row.browserRenewalV1 !== undefined && (typeof row.browserRenewalV1 !== 'boolean' ||
      (row.browserRenewalV1 && !machine))) fail('managed_config_invalid');
  if (typeof row.url !== 'string' || (machine ? Object.hasOwn(row, 'bearer') :
      typeof row.bearer !== 'string' || row.bearer.length < 1 ||
      row.bearer.length > 4096 || /[\r\n]/.test(row.bearer)) || !id(row.runnerId) || !id(row.registrationId) ||
      typeof row.socketPath !== 'string' || !isAbsolute(row.socketPath) ||
      typeof row.certificatePath !== 'string' || !isAbsolute(row.certificatePath) ||
      typeof row.privateKeyPath !== 'string' || !isAbsolute(row.privateKeyPath) ||
      row.iceServers !== undefined && !Array.isArray(row.iceServers)) fail('managed_config_invalid');
  let pairingV1: ManagedConfig['pairingV1'];
  let scopedLocalV1: ManagedConfig['scopedLocalV1'];
  if (v1) {
    if (row.interactiveV1 !== undefined && typeof row.interactiveV1 !== 'boolean')
      fail('managed_config_invalid');
    if (row.ownerSessionsFileV1 !== undefined && (!row.ownerControlV1 || Object.hasOwn(row, 'allowedSessions') ||
        typeof row.ownerSessionsFileV1 !== 'string' || !isAbsolute(row.ownerSessionsFileV1) ||
        resolve(row.ownerSessionsFileV1) !== row.ownerSessionsFileV1 || row.ownerSessionsFileV1.includes('\0') ||
        Buffer.byteLength(row.ownerSessionsFileV1) > 1024)) fail('managed_config_invalid');
    if (row.ownerWorkspaceV1 !== undefined && (!row.ownerControlV1 || typeof row.ownerWorkspaceV1 !== 'string' ||
        !isAbsolute(row.ownerWorkspaceV1))) fail('managed_config_invalid');
    if (row.ownerControlV1 !== undefined && (!machine || row.interactiveV1 !== true || !row.scopedLocalV1 ||
        typeof row.ownerControlV1 !== 'string' || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(row.ownerControlV1)))
      fail('managed_config_invalid');
    if (row.ownerUploadsV1 !== undefined && row.ownerUploadsV1 !== row.ownerDocumentsV1)
      fail('managed_config_invalid');
    if (row.ownerDocumentsV1 !== undefined && row.ownerDocumentsV1 !== row.ownerControlV1)
      fail('managed_config_invalid');
    const raw = asObject(row.pairingV1);
    if (Object.keys(raw).length !== 2 || !Object.hasOwn(raw, 'account') || !Object.hasOwn(raw, 'statePath') ||
        typeof raw.account !== 'string' || Buffer.byteLength(raw.account, 'utf8') < 1 ||
        Buffer.byteLength(raw.account, 'utf8') > 255 || /[\x00-\x1f\x7f]/.test(raw.account) ||
        typeof raw.statePath !== 'string' || !isAbsolute(raw.statePath) ||
        Buffer.byteLength(raw.statePath, 'utf8') > 1024 || row.remoteFingerprint !== undefined)
      fail('managed_config_invalid');
    pairingV1 = {account: raw.account, statePath: raw.statePath};
    if (row.scopedLocalV1 !== undefined) {
      const local = asObject(row.scopedLocalV1);
      if (Object.keys(local).length !== 3 || !Object.hasOwn(local, 'socketPath') ||
          !Object.hasOwn(local, 'clientId') || !Object.hasOwn(local, 'secret') ||
          typeof local.socketPath !== 'string' || !isAbsolute(local.socketPath) ||
          typeof local.clientId !== 'string' || typeof local.secret !== 'string')
        fail('managed_config_invalid');
      try { createScopedSessionClient(local.socketPath, {clientId: local.clientId,
        secret: local.secret}); }
      catch { fail('managed_config_invalid'); }
      scopedLocalV1 = {socketPath: local.socketPath, clientId: local.clientId,
        secret: local.secret};
    }
  }
  let url: URL;
  try { url = new URL(row.url); } catch { return fail('managed_config_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/') fail('managed_config_invalid');
  let credential: ManagedConfig['bearer'];
  try { credential = machine ? machineIdentity(row.machineIdentityV1, url) : row.bearer as string; }
  catch { return fail('managed_config_invalid'); }
  let allowedPrivateCidrs: readonly string[];
  try { allowedPrivateCidrs = validatePrivateCandidateCidrs(row.allowedPrivateCidrs); }
  catch { return fail('managed_config_invalid'); }
  let allowedSessions: SessionIdentity[] = [];
  if (row.allowedSessions !== undefined) {
    if (!Array.isArray(row.allowedSessions) || row.allowedSessions.length > MAX_INVENTORY_ITEMS) fail('managed_config_invalid');
    try { allowedSessions = parseAllowedSessions(row.allowedSessions); }
    catch { fail('managed_config_invalid'); }
  }
  return {
    version: 1, url: url.origin, bearer: credential, runnerId: row.runnerId as string,
    registrationId: row.registrationId as string,
    socketPath: row.socketPath, localFingerprint: pin(row.localFingerprint),
    ...(row.remoteFingerprint === undefined ? {} : {remoteFingerprint: pin(row.remoteFingerprint)}),
    certificatePath: row.certificatePath,
    privateKeyPath: row.privateKeyPath, allowedPrivateCidrs, allowedSessions,
    ...(pairingV1 ? {pairingV1} : {}),
    ...(v1 && typeof row.ownerSessionsFileV1 === 'string' ? {ownerSessionsFileV1: row.ownerSessionsFileV1} : {}),
    ...(v1 && typeof row.ownerWorkspaceV1 === "string" ? {ownerWorkspaceV1: row.ownerWorkspaceV1} : {}),
    ...(v1 && typeof row.ownerControlV1 === 'string' ? {ownerControlV1: row.ownerControlV1} : {}),
    ...(v1 && typeof row.ownerUploadsV1 === 'string' ? {ownerUploadsV1: row.ownerUploadsV1} : {}),
    ...(v1 && typeof row.ownerDocumentsV1 === 'string' ? {ownerDocumentsV1: row.ownerDocumentsV1} : {}),
    ...(row.browserRenewalV1 === true ? {browserRenewalV1: true} : {}),
    ...(v1 && row.interactiveV1 === true ? {interactiveV1: true} : {}),
    ...(scopedLocalV1 ? {scopedLocalV1} : {}),
    ...(row.iceServers === undefined ? {} : {iceServers: row.iceServers as RTCIceServer[]}),
  };
}

// Werift's local offer contains its gathered candidates and uses two harmless
// SDP spellings outside the bounded signaling profile. The wire description
// carries only the canonical profile; candidates are submitted separately.
function managedOfferSdp(sdp: string): {description: string; candidates: string[]} {
  const candidates: string[] = [];
  const lines = sdp.split(/\r\n|\n|\r/).filter(Boolean).flatMap(line => {
    if (line.startsWith('a=candidate:')) { candidates.push(line.slice(2)); return []; }
    if (line === 'a=end-of-candidates') return [];
    const origin = /^o=- ([0-9]+) ([0-9]+) IN IP4 0\.0\.0\.0$/.exec(line);
    if (origin) return [`o=rtc ${origin[1]} ${origin[2]} IN IP4 127.0.0.1`];
    if (line === 'a=max-message-size:65536') return ['a=max-message-size:262144'];
    return [line];
  });
  return {description: lines.join('\r\n') + '\r\n', candidates};
}

function managedCandidate(line: string, foundations: Map<string, number>) {
  const match = /^candidate:([A-Za-z0-9]{1,64}) (.+)$/.exec(line);
  if (!match) fail('candidate_invalid');
  let foundation = foundations.get(match[1]!);
  if (foundation === undefined) {
    foundation = foundations.size + 1;
    foundations.set(match[1]!, foundation);
  }
  return candidateToSignal({candidate: `candidate:${foundation} ${match[2]}`});
}

async function runManaged(config: ManagedConfig, v1?: ManagedV1Context): Promise<void> {
  managedPhase = 'certificate';
  const [certificatePem, privateKeyPem] = await Promise.all([
    readFile(config.certificatePath, 'utf8'), readFile(config.privateKeyPath, 'utf8'),
  ]);
  const certificate = new RTCCertificate(privateKeyPem, certificatePem, {
    hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.ecdsa_3,
  });
  const fingerprints = certificate.getFingerprints().filter(item => item.algorithm.toLowerCase() === 'sha-256');
  if (fingerprints.length !== 1 || pin(fingerprints[0]!.value) !== config.localFingerprint) fail('local_fingerprint_mismatch');
  managedPhase = 'invitation';
  const identity = config.bearer;
  const persistent = typeof identity !== 'string' && v1?.foreground === true;
  const client = typeof identity === 'string'
    ? {coordination: createRunnerCoordination(config.url, identity), renewal: null}
    : runnerEndpoints(config.url, () => issueCredential(identity, new X509Certificate(certificatePem), v1?.signal),
        {enabled: config.browserRenewalV1 === true, pause: persistent ? waitForNetwork : undefined});
  const invitations = {...client, coordination: distinctInvites(client.coordination)};
  await serveConnections(persistent, v1?.signal,
    () => runSelection(config, certificate, invitations, v1), () => v1?.resetConnection(), reportDiagnostic);
}

async function runSelection(config: ManagedConfig, certificate: RTCCertificate,
  {coordination, renewal}: ReturnType<typeof runnerEndpoints>, v1?: ManagedV1Context): Promise<void> {
  managedPhase = 'invitation';
  let selection: string | null = null;
  do {
    if (v1?.foreground && typeof config.bearer !== 'string' && v1.signal.aborted) return;
    selection = await coordination.invite(config.runnerId, config.registrationId, v1?.signal);
    v1?.progress(selection === null ? 'waiting' : 'negotiating');
    if (selection === null) await new Promise(resolveDelay => setTimeout(resolveDelay, 500));
  } while (selection === null);
  // Neither accept nor submit is replayed if its response is lost.
  managedPhase = 'accept';
  const acceptedBrowserPin = await coordination.accept(selection, v1?.signal);
  let remoteFingerprint: string | undefined;
  if (v1) {
    if (acceptedBrowserPin !== null || config.remoteFingerprint !== undefined)
      fail('remote_fingerprint_unavailable');
  } else {
    try { remoteFingerprint = resolveManagedRemoteFingerprint(config.remoteFingerprint, acceptedBrowserPin); }
    catch { fail('remote_fingerprint_unavailable'); }
  }
  const peer = new RTCPeerConnection({iceServers: config.iceServers ?? [], certificates: [certificate]});
  const channel = peer.createDataChannel('terminal-output', config.ownerDocumentsV1 ? {protocol: config.ownerUploadsV1 ? UPLOAD_PROTOCOL : DOCUMENT_PROTOCOL} : {});
  channel.onmessage = () => channel.close();
  const exchange = v1 && renewal ? beginSelectionRenewal(v1.provider, {
    id: selection, registration: config.registrationId, runner: config.runnerId,
    deadlineMs: performance.now() + 60_000, signal: v1.signal,
  }, renewal) : undefined;
  let renew: RenewalConfirmation;
  const persistent = v1?.foreground === true && typeof config.bearer !== 'string';
  const lostPeer = watchPeerLoss(peer, channel, persistent);
  let historySent = false;
  try {
    managedPhase = 'offer';
    await peer.setLocalDescription(await peer.createOffer());
    const local = peer.localDescription;
    if (!local || local.type !== 'offer' || typeof local.sdp !== 'string' ||
        sdpFingerprint(local.sdp) !== config.localFingerprint) fail('local_fingerprint_mismatch');
    const wire = managedOfferSdp(local.sdp);
    if (wire.candidates.length > 32) fail('too_many_candidates');
    managedPhase = 'submit';
    await coordination.submit(selection, 0, sdpToDescription('offer', wire.description), v1?.signal);
    // A browser starts ICE checks as soon as it receives a candidate. Keep
    // its connectivity deadline out of the local operator's decision window.
    const publishCandidates = async () => {
      managedPhase = 'submit';
      let outgoing = 1;
      const foundations = new Map<string, number>();
      for (const candidate of wire.candidates) {
        await coordination.submit(selection, outgoing++, managedCandidate(candidate, foundations), v1?.signal);
      }
      await coordination.submit(selection, outgoing, {version: 1, kind: 'end'}, v1?.signal);
    };
    if (!v1) await publishCandidates();

    let after = -1;
    let answerReceived = false, remoteEnded = false;
    let remoteCandidateCount = 0, acceptedRemoteCandidates = 0;
    let answerSdp: string | undefined;
    let pairing: {attemptNonce: Uint8Array; challenge?: Uint8Array} | undefined;
    const acceptRemoteCandidate = createRemoteCandidateGuard(config.allowedPrivateCidrs);
    const deadline = Date.now() + 120_000;
    managedPhase = 'receive';
    while (Date.now() < deadline && !remoteEnded) {
      const received = await coordination.receive(selection, after, v1?.signal);
      for (const item of received) {
        if (remoteEnded) fail('signal_after_end');
        if (item.sequence !== after + 1) fail('signal_sequence_invalid');
        const signal = parseSignalMessage(item.message);
        if (signal.kind === 'description') {
          if (answerReceived || signal.role !== 'answer') fail('answer_invalid');
          const answer = descriptionToSdp(signal);
          if (!answer.sdp || !v1 && sdpFingerprint(answer.sdp) !== remoteFingerprint)
            fail('remote_fingerprint_mismatch');
          if (v1) {
            if (!signal.pairing_v1) fail('pairing_answer_invalid');
            pairing = {attemptNonce: decodeBase64url32(signal.pairing_v1.attempt_nonce),
              ...(signal.pairing_v1.pairing_challenge === undefined ? {} :
                {challenge: decodeBase64url32(signal.pairing_v1.pairing_challenge)})};
            answerSdp = answer.sdp;
            const answerFingerprint = Buffer.from(sdpFingerprint(answerSdp), 'hex');
            if (answerFingerprint.length !== 32 || !config.pairingV1) fail('pairing_answer_invalid');
            renew = await exchange?.answer(pairing.challenge);
            managedPhase = 'consent';
            await installManagedV1Answer({attempt: {account: config.pairingV1.account,
              registration: config.registrationId, runner: config.runnerId,
              selection, answerSdp, attemptNonce: pairing.attemptNonce,
              ...(pairing.challenge ? {pairingChallenge: pairing.challenge} : {}),
              browserFingerprint: answerFingerprint},
            signal: v1.signal, preConsent: v1.preConsent, publishCandidates,
            hasActiveApproval: request => v1.provider.hasActiveApproval(request),
            install: sdp => peer.setRemoteDescription({type: 'answer', sdp})});
            managedPhase = 'receive';
          } else await peer.setRemoteDescription(answer);
          answerReceived = true;
        } else if (signal.kind === 'candidate') {
          managedPhase = 'candidate';
          if (!answerReceived) fail('candidate_before_answer');
          if (v1 && ++remoteCandidateCount > MAX_REMOTE_CANDIDATES) fail('too_many_remote_candidates');
          // A browser may publish multiple interfaces, including unresolvable ones.
          // Count all of them, but forward only a pinned, policy-approved address.
          const address = v1 ? await resolveAllowedCandidate(signal.candidate.address, v1.signal,
            config.allowedPrivateCidrs) : signal.candidate.address;
          if (address === null) { after = item.sequence; managedPhase = 'receive'; continue; }
          if (v1) acceptedRemoteCandidates++;
          else {
            const candidateResult = acceptRemoteCandidate(address);
            if (candidateResult === 'too_many') fail('too_many_remote_candidates');
            if (candidateResult === 'address_refused') fail('candidate_address_refused');
          }
          await peer.addIceCandidate(signalToCandidate({...signal,
            candidate: {...signal.candidate, address}}));
          managedPhase = 'receive';
        } else {
          if (!answerReceived || remoteEnded) fail('end_before_answer');
          await peer.addIceCandidate(null);
          remoteEnded = true;
        }
        after = item.sequence;
      }
      if (!received.length) await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
    }
    if (!remoteEnded) fail('answer_timeout');
    if (v1 && !acceptedRemoteCandidates) fail('candidate_address_refused');
    managedPhase = 'channel';
    await waitDataChannelOpen(channel);
    if (v1?.signal.aborted) fail('pairing_denied');
    let ready: PairingReadyHandoff | undefined;
    let interactiveFingerprint: Uint8Array | undefined;
    let authorizeControl = v1?.confirmInteractive;
    let documentAuthority: DocumentAuthority | undefined;
    let ownerDeadline: AbortSignal | undefined;
    if (v1) {
      if (!answerSdp || !pairing || !config.pairingV1) fail('pairing_answer_invalid');
      const answerFingerprint = Buffer.from(sdpFingerprint(answerSdp), 'hex');
      const observed = observeApprovedBrowserCertificate(peer, answerFingerprint);
      v1.setObserved(observed);
      managedPhase = 'pairing';
      if (v1.signal.aborted) fail('pairing_denied');
      const decision = await v1.authorize({registration: config.registrationId,
        runner: config.runnerId, browserFingerprint: observed.fingerprint,
        ...(pairing.challenge ? {pairingChallenge: pairing.challenge} : {})}, selection,
      answerSdp, pairing.attemptNonce, renew);
      if (!decision) fail('pairing_denied');
      interactiveFingerprint = Uint8Array.from(decision.browserFingerprint);
      ready = await completeManagedV1Pairing({peer, channel, decision,
        scope: {account: config.pairingV1.account, registration: config.registrationId, runner: config.runnerId},
        attemptNonce: pairing.attemptNonce, runnerFingerprint: Buffer.from(config.localFingerprint, 'hex'),
        offerSdp: wire.description, answerSdp, signal: v1.signal});
      const approval = config.ownerControlV1;
      if (approval) {
        const file = config.ownerSessionsFileV1;
        if ((config.ownerWorkspaceV1 || file) && await approvalDigest(decision.approvalEnvelope) !== approval)
          fail('pairing_denied');
        const envelope = parseSignedEnvelope(decision.approvalEnvelope);
        if (envelope.kind !== 'pairing_approval_v1') fail('pairing_denied');
        ownerDeadline = ownerTerminalDeadline(envelope.approval.expiry, decision.browserCertificateExpiresMs)
          ?? fail('pairing_denied');
        // Keep the process configuration immutable. Each browser gets its own snapshot.
        if (file) config = {...config, allowedSessions: await ownerMenuSnapshot(file, approval, ready)};
        const policy = {approval, sessions: config.allowedSessions,
          ...(file ? {current: (session: SessionIdentity) => ownerSessionCurrent(file, approval, session)} : {})};
        authorizeControl = (request, signal) => ownerControlAllowed(v1.provider, decision, policy, request, signal);
        if (config.ownerDocumentsV1) documentAuthority = ownerDocumentAuthority(v1.provider, decision,
          policy, interactiveFingerprint, config.ownerDocumentsV1);
      }
      v1.progress('paired', Buffer.from(interactiveFingerprint).toString('hex').toUpperCase());
    }
    managedPhase = 'inventory';
    const observation = v1 ? AbortSignal.any([v1.signal, ...(lostPeer ? [lostPeer] : []),
      ...(ownerDeadline ? [ownerDeadline] : [])]) : undefined;
    await observeManaged(config, channel, ready,
      v1 && observation && (config.interactiveV1 || config.scopedLocalV1) && interactiveFingerprint && authorizeControl ? {signal: observation,
        browserFingerprint: interactiveFingerprint, confirm: authorizeControl,
        ...(documentAuthority ? {documentAuthority} : {})} : undefined,
      observation, (phase, value) => v1?.progress(phase, value), () => { historySent = true; });
    managedPhase = 'close';
    await closeDataChannelGracefully(channel, undefined, lostPeer);
  } catch (error) {
    if (!abandonedChannel(error, channel.readyState, persistent, historySent)) throw error;
    reportDiagnostic(error);
  } finally {
    exchange?.close();
    channel.close();
    await peer.close();
  }
}

async function runManagedV1(config: ManagedConfig, headless: boolean): Promise<void> {
  if (!config.pairingV1) fail('managed_config_invalid');
  const strings = (process.env.LANGUAGE || process.env.LANG || '').startsWith('fr') ? fr : en;
  if (headless && (config.interactiveV1 || config.scopedLocalV1 || config.browserRenewalV1)) fail('managed_config_invalid');
  const console = headless ? null : openForegroundPairingConsole({account: config.pairingV1.account,
    registration: config.registrationId, runner: config.runnerId}, {
    inviteHint: strings['runnerPairing.inviteHint'], invitation: strings['runnerPairing.invitation'],
    conflict: strings['runnerPairing.conflict'],
    consent: strings['runnerPairing.consent'], denied: strings['runnerPairing.denied'],
    account: strings['runnerPairing.account'], registration: strings['runnerPairing.registration'],
    runner: strings['runnerPairing.runner'], fingerprint: strings['runnerPairing.fingerprint'],
    challenge: strings['runnerPairing.challenge'], attempt: strings['runnerPairing.attempt'],
    interactiveConsent: strings['runnerPairing.interactiveConsent'],
    session: strings['runnerPairing.session'], incarnation: strings['runnerPairing.incarnation'],
  });
  let observed: ObservedBrowserCertificate | null = null;
  const controller = new AbortController();
  const consent = console && new ManagedV1ConsentGate(console, controller.signal);
  let active: {selection: string; answerSdp: string; attemptNonce: Uint8Array} | null = null;
  try {
    const provider = await createLocalPairingProvider({statePath: config.pairingV1.statePath,
      account: config.pairingV1.account,
      confirm: request => active && consent ? Promise.resolve(consent.consume(request,
        active.selection, active.answerSdp, active.attemptNonce)) : Promise.resolve(false),
      browserCertificateExpiresMs: request => observed && request.registration === config.registrationId &&
        request.runner === config.runnerId && Buffer.from(observed.fingerprint).equals(request.browserFingerprint) ?
        observed.expiresAtMs : Number.NaN});
    console?.setProvider(provider);
    const run = () => runManaged(config, {provider, signal: controller.signal,
      progress: (phase, value) => console?.progress(phase, value),
      foreground: !headless,
      resetConnection: () => {
        observed = null;
        consent?.clear();
        console?.progress('connecting');
      },
      setObserved: value => { observed = value; },
      preConsent: attempt => consent ? consent.approveBeforeTransport(attempt,
        provider.discardInvitation, provider.retireConflictingInvitation) : Promise.reject(new Error('pairing_denied')),
      confirmInteractive: (request, signal) => console?.confirmInteractive(request, signal) ?? Promise.resolve(false),
      authorize: async (request, selection, answerSdp, attemptNonce, renew) => {
        active = {selection, answerSdp, attemptNonce};
        try {
          if (renew) return request.pairingChallenge
            ? await renew(selection, Buffer.from(request.pairingChallenge).toString('base64url'), request.browserFingerprint)
            : null;
          return await provider.authorize(request);
        }
        finally { active = null; consent?.clear(); }
      }});
    if (console) await supervisePairingConsole(console, controller, run);
    else await run();
  } finally { console?.close(); }
}

async function main(): Promise<void> {
  if (process.argv[2] === '--version') {
    process.stdout.write('0.1.0\n');
    return;
  }
  if (process.argv.length === 3 && process.argv[2] === '--managed') {
    let raw: unknown;
    try { raw = JSON.parse(await readLine(process.stdin, MAX_CONFIG_BYTES)); }
    catch { fail('managed_config_invalid'); }
    await runManaged(managedConfig(raw));
    return;
  }
  const headless = process.argv.length === 4 && process.argv[3] === '--headless';
  if ((process.argv.length === 3 || headless) && process.argv[2] === '--managed-v1') {
    let raw: unknown;
    try { raw = JSON.parse(await readLine(process.stdin, MAX_CONFIG_BYTES)); }
    catch { fail('managed_config_invalid'); }
    await runManagedV1(managedConfig(raw, true), headless);
    return;
  }
  if (process.argv.length !== 4 || process.argv[2] !== '--config') fail('usage: mesh-readonly-runner --config FILE');
  const config = await loadConfig(process.argv[3]!);
  const [certificatePem, privateKeyPem] = await Promise.all([
    readFile(config.certificatePath, 'utf8'), readFile(config.privateKeyPath, 'utf8'),
  ]);
  const certificate = new RTCCertificate(privateKeyPem, certificatePem, {
    hash: HashAlgorithm.sha256_4,
    signature: SignatureAlgorithm.ecdsa_3,
  });
  const localFingerprints = certificate.getFingerprints().filter(item => item.algorithm.toLowerCase() === 'sha-256');
  if (localFingerprints.length !== 1 || pin(localFingerprints[0]!.value) !== config.localFingerprint) fail('local_fingerprint_mismatch');
  const offerValue = asObject(JSON.parse(await readLine(process.stdin, MAX_SIGNAL_BYTES)));
  if (Object.keys(offerValue).some(key => key !== 'type' && key !== 'sdp')) fail('invalid_offer');
  const offer: RTCSessionDescriptionInit = {type: offerValue.type as 'offer', sdp: offerValue.sdp as string};
  verifyRemoteSdp(offer, config.remoteFingerprint);

  const peer = new RTCPeerConnection({iceServers: config.iceServers ?? [], certificates: [certificate]});
  let channel: RTCDataChannel | undefined;
  let channelResolve: ((value: RTCDataChannel) => void) | undefined;
  let channelReject: ((reason: Error) => void) | undefined;
  const incomingChannel = new Promise<RTCDataChannel>((resolveChannel, rejectChannel) => {
    channelResolve = resolveChannel;
    channelReject = rejectChannel;
  });
  peer.ondatachannel = ({channel: received}) => {
    if (channel || received.label !== 'terminal-output') {
      received.close();
      channelReject?.(new Error('data_channel_unavailable'));
      return;
    }
    if (received.ordered !== true || received.maxRetransmits != null || received.maxPacketLifeTime != null) {
      received.close();
      channelReject?.(new Error('data_channel_unreliable'));
      return;
    }
    channel = received;
    // The channel is deliberately output-only; any client payload closes it without a PTY effect.
    channel.onmessage = () => received.close();
    channelResolve?.(received);
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected' || peer.connectionState === 'closed') {
      channelReject?.(new Error('peer_connection_unavailable'));
      channel?.close();
    }
  };
  try {
    await peer.setRemoteDescription(offer);
    await peer.setLocalDescription(await peer.createAnswer());
    const answer = peer.localDescription;
    if (!answer || answer.type !== 'answer' || typeof answer.sdp !== 'string') fail('answer_unavailable');
    if (sdpFingerprint(answer.sdp) !== config.localFingerprint) fail('local_fingerprint_mismatch');
    process.stdout.write(`${JSON.stringify(answer)}\n`);
    const opened = await incomingChannel;
    await waitDataChannelOpen(opened);
    await observe(config, opened);
    await closeDataChannelGracefully(opened);
  } finally {
    channel?.close();
    peer.close();
  }
}

function reportDiagnostic(error: unknown) {
  if (process.env.MESH_RUNNER_DIAGNOSTIC === '1') {
    const code = managedDiagnosticCode(error);
    process.stderr.write(`mesh-readonly-runner: managed_diagnostic phase=${managedPhase} code=${code}\n`);
  }
}

main().catch(error => {
  const managed = process.argv[2] === '--managed' || process.argv[2] === '--managed-v1';
  if (managed) reportDiagnostic(error);
  const message = managed ? 'managed_runner_failed'
    : error instanceof Error ? error.message : 'runner_failed';
  process.stderr.write(`mesh-readonly-runner: ${message}\n`);
  process.exitCode = 1;
});
