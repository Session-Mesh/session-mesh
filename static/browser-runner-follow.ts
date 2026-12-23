// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {answerPinnedRunnerOffer, runnerSdpFingerprint} from './runner-offer-answer.ts';
import {awaitBrowserPairingProof} from './browser-pairing-v1.ts';
import {decodeBase64url32, encodeBase64url32, equalBytes, parseSignedEnvelope, validPairingLabel} from
  './local-pairing-v1.ts';
import type {PairingExpectation} from './local-pairing-v1.ts';
import {createReadOnlyRemoteTransport} from './readonly-remote-transport.ts';
import {createRunnerOutputSource} from './runner-output-source.ts';
import {createRunnerInteractiveControl} from './runner-interactive-v3.ts';
import {createRunnerInventoryControl} from './runner-inventory-v3.ts';
import {createRunnerUpload, UPLOAD_PROTOCOL} from './runner-upload-v3.ts';
import {createDocumentReader, DOCUMENT_PROTOCOL} from './runner-document-v3.ts';
import type {ExactRunnerSession, RunnerOutputProtocol, RunnerSessionChooser, ScopedRunnerRequest} from './runner-output-source.ts';
import {descriptionToSdp, localCandidateToSignal, parseSignalMessage, localAnswerToDescription, signalToCandidate} from
  './runner-signaling-v1.ts';
import type {SignalMessage} from './runner-signaling-v1.ts';
import type {MeshTransport} from './transport-contract.ts';

export type RunnerSelection = Readonly<{id: string; registrationId: string; runnerId: string}>;
export type SignalEvent = Readonly<{sequence: number; message: unknown}>;
export type ScopedSignaling = Readonly<{
  receive(after: number, signal: AbortSignal): Promise<readonly SignalEvent[]>;
  submit(sequence: number, message: SignalMessage, signal: AbortSignal): Promise<void>;
}>;
export type BrowserFollowOptions = Readonly<{
  protocol: RunnerOutputProtocol['protocol'];
  selection: RunnerSelection;
  /** Required only for the explicit compatibility protocol. */
  session?: ExactRunnerSession;
  /** Required only for the explicit inventory protocol. */
  selectSession?: RunnerSessionChooser;
  /** Resolved from an independent, administrated pairing record for this exact registration. */
  resolvePin: (selection: RunnerSelection, signal: AbortSignal) => Promise<string | null>;
  /** Its SHA-256 fingerprint has already been provisioned to the runner independently of signaling. */
  browserCertificate: RTCCertificate;
  signaling: ScopedSignaling;
  requestScoped: ScopedRunnerRequest;
  signal: AbortSignal;
  rtcConfig?: RTCConfiguration;
}>;
export type BrowserPairedFollowOptions = Readonly<Omit<BrowserFollowOptions,
  'protocol' | 'session' | 'resolvePin'> & {
  protocol: 'inventory-v2';
  /** Dormant until the runner's direct scoped snapshot protocol is qualified. */
  directScopedInventory?: boolean;
  saveVerifiedApproval?: (envelope: string) => Promise<boolean>;
  /** Only the negotiated renewal can replace an expired approval before inventory. */
  saveRenewedApproval?: (envelope: string) => Promise<boolean>;
  pairing: Readonly<{
    account: string;
    runnerPublicKey: string;
    pairingChallenge: string;
    retainedApproval?: string;
  }>;
}>;
export type BrowserRunnerConnection = Readonly<{transport: MeshTransport; session: ExactRunnerSession; close(): void;
  /** Present only after signed approval, attestation, ready and exact session selection. */
  verifiedApprovalEnvelope?: string;
  networkLoss?: AbortSignal;
  /** Scoped to the selected terminal and available only for a live interactive grant. */
  readonly requestUpload?: MeshTransport['request'] | undefined;
  readonly requestDocument?: MeshTransport['request'] | undefined;
  /** Explicit second TTY consent, after pairing proof and exact selection. Absent for legacy. */
  requestInteractive?: (signal: AbortSignal) => Promise<ReturnType<typeof createRunnerInteractiveControl>>}>;

/** Notify the current owner before transport disposal. Never retry a closed channel or a local quit. */
export function watchNetworkHandoff(peer: Pick<RTCPeerConnection, 'connectionState' | 'addEventListener'> &
  Partial<Pick<RTCPeerConnection, 'iceConnectionState'>>,
  lifetime: AbortSignal,
  view: Pick<Window, 'addEventListener'> & {document: Pick<Document, 'hidden' | 'addEventListener'>}
    | undefined = globalThis.window): AbortSignal {
  const loss = new AbortController();
  const grace = 8_000;
  let offlineSince: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => { clearTimeout(timer); timer = undefined; };
  const stop = () => { offlineSince = undefined; reset(); };
  lifetime.addEventListener('abort', stop, {once: true});
  loss.signal.addEventListener('abort', stop, {once: true});
  // ICE may recover or fail before the aggregate state changes. Read both
  // again when the timer runs, even if a suspended tab missed the event.
  const update = (elapsed: boolean) => {
    if (lifetime.aborted || loss.signal.aborted) return;
    const state = peer.connectionState;
    const ice = peer.iceConnectionState;
    if (state === 'closed' || ice === 'closed') return stop();
    if (state === 'failed' || ice === 'failed') {
      loss.abort();
    } else if (ice === 'disconnected' ||
        (state === 'disconnected' && ice !== 'connected' && ice !== 'completed')) {
      if (elapsed) loss.abort();
      else schedule();
    } else reset();
  };
  const schedule = () => {
    const remaining = offlineSince === undefined ? grace : grace - (performance.now() - offlineSince);
    if (remaining <= 0) update(true);
    else timer ??= setTimeout(() => { timer = undefined; update(true); }, Math.ceil(remaining));
  };
  const changed = () => update(false);
  peer.addEventListener('connectionstatechange', changed, {signal: lifetime});
  peer.addEventListener('iceconnectionstatechange', changed, {signal: lifetime});
  // A phone can suspend before the first ICE event. Reuse the same grace
  // timer on wake and drop the page listeners when this peer loses ownership.
  if (view) {
    const signal = AbortSignal.any([lifetime, loss.signal]);
    view.addEventListener('pageshow', changed, {signal});
    // A visible tab can regain connectivity without a page lifecycle event.
    // Recheck the peer rather than assuming that a network change broke it.
    // Start the same grace period when the browser notices an outage first.
    // ICE may take several seconds to report it. An offline event alone
    // never retires a peer. Recheck both states before notifying the owner.
    view.addEventListener('offline', () => {
      // A healthy recheck can clear the timer before ICE reports the outage.
      // Keep the first observation until connectivity returns or ownership ends.
      offlineSince ??= performance.now();
      schedule();
    }, {signal});
    view.addEventListener('online', () => { offlineSince = undefined; changed(); }, {signal});
    view.document.addEventListener('visibilitychange', () => {
      if (!view.document.hidden) changed();
    }, {signal});
  }
  return loss.signal;
}

const PIN = /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i;
const pinBytes = (pin: string): Uint8Array => {
  if (!PIN.test(pin)) throw new TypeError('runner_pin_invalid');
  return Uint8Array.from(pin.split(':').map(part => parseInt(part, 16)));
};
const MAX_ATTEMPT_MS = 115_000;
const validRegistration = (value: string) => /^[\x21-\x7e]{1,128}$/.test(value);
export const withAbort = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => new Promise((resolve, reject) => {
  // Work may have synchronously aborted its own signal before returning a rejected promise.
  if (signal.aborted) { void work.catch(() => {}); reject(signal.reason); return; }
  const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
  signal.addEventListener('abort', abort, {once: true});
  work.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
    error => { signal.removeEventListener('abort', abort); reject(error); });
});
export const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(done, ms);
  const aborted = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(signal.reason); };
  function done() { signal.removeEventListener('abort', aborted); resolve(); }
  signal.addEventListener('abort', aborted, {once: true});
});
export const browserCertificateSha256 = (certificate: RTCCertificate): string => {
  const pins = certificate.getFingerprints().filter(row => row.algorithm?.toLowerCase() === 'sha-256');
  const pin = pins.length === 1 ? pins[0]?.value : null;
  if (!pin || !PIN.test(pin)) throw new TypeError('browser_pin_unavailable');
  return pin.toUpperCase();
};
const sdpPin = (sdp: string) => {
  const pins = sdp.split(/\r\n|\n|\r/).filter(line => /^a=fingerprint:/i.test(line));
  if (pins.length !== 1 || !/^a=fingerprint:sha-256 (?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(pins[0]!))
    throw new TypeError('browser_answer_pin_invalid');
  return pins[0]!.slice('a=fingerprint:sha-256 '.length).toUpperCase();
};

/** Follow one approved selection. No credential, pin, SDP or replay is inferred from discovery. */
export async function connectPinnedRunner(options: BrowserFollowOptions): Promise<BrowserRunnerConnection> {
  return connectRunner(options);
}

/** Follow a locally scanned runner. Discovery never supplies the signing key or challenge. */
export async function connectPairedRunner(options: BrowserPairedFollowOptions): Promise<BrowserRunnerConnection> {
  return connectRunner(options);
}

async function connectRunner(options: BrowserFollowOptions | BrowserPairedFollowOptions): Promise<BrowserRunnerConnection> {
  const paired = 'pairing' in options;
  const {selection, signaling, signal, requestScoped} = options;
  let scopedInventory: ReturnType<typeof createRunnerInventoryControl> | null = null;
  let interactiveControl: ReturnType<typeof createRunnerInteractiveControl> | null = null;
  let interactiveClaimed = false;
  const directScoped = paired && options.directScopedInventory === true;
  const effectiveRequestScoped: ScopedRunnerRequest = (input, init) =>
    directScoped ? (scopedInventory?.request(input, init) ?? Promise.reject(new Error('runner_inventory_unavailable')))
      : requestScoped(input, init);
  if ((options.protocol !== 'legacy-exact' && options.protocol !== 'inventory-v2') ||
      !/^[A-Za-z0-9_-]{43}$/.test(selection.id) || !validRegistration(selection.registrationId) ||
      !validRegistration(selection.runnerId) ||
      signal.aborted || (options.protocol === 'legacy-exact' ? !options.session : !options.selectSession) ||
      (paired && (options.protocol !== 'inventory-v2' ||
        !validPairingLabel(options.pairing.account)))) {
    throw new TypeError('runner_selection_invalid');
  }
  const lifetime = new AbortController(), deadline = new AbortController();
  const expire = () => deadline.abort(new Error('runner_attempt_timeout'));
  let timer = setTimeout(expire, MAX_ATTEMPT_MS);
  const linked = AbortSignal.any([signal, lifetime.signal, deadline.signal]);
  let pin: string | null, ownPin: string, peer: RTCPeerConnection;
  let pairingKey: Uint8Array | null = null, pairingChallenge: Uint8Array | null = null;
  let attemptNonce: Uint8Array | null = null;
  try {
    if (paired) {
      pairingKey = decodeBase64url32(options.pairing.runnerPublicKey);
      // Reconnection attests the challenge sealed in the retained approval.
      // A fresh local invitation may contain a different, unconsumed challenge.
      const currentChallenge = decodeBase64url32(options.pairing.pairingChallenge);
      if (options.pairing.retainedApproval === undefined) pairingChallenge = currentChallenge;
      else {
        const envelope = parseSignedEnvelope(options.pairing.retainedApproval);
        if (envelope.kind !== 'pairing_approval_v1' ||
            !equalBytes(envelope.approval.runnerPublicKey, pairingKey) ||
            envelope.approval.account !== options.pairing.account ||
            envelope.approval.registration !== selection.registrationId ||
            envelope.approval.runner !== selection.runnerId)
          throw new TypeError('runner_pairing_approval_invalid');
        pairingChallenge = Uint8Array.from(envelope.approval.pairingChallenge);
      }
      attemptNonce = crypto.getRandomValues(new Uint8Array(32));
      pin = null;
    } else {
      pin = await withAbort(options.resolvePin(selection, linked), linked);
      if (!pin || !PIN.test(pin) || linked.aborted) throw new TypeError('runner_pin_unavailable');
    }
    ownPin = browserCertificateSha256(options.browserCertificate);
    peer = new RTCPeerConnection({...options.rtcConfig, certificates: [options.browserCertificate]});
  } catch (error) { clearTimeout(timer); throw error; }
  let transport: MeshTransport | null = null, after = -1, sent = 0, offerSeen = false, remoteEnd = false;
  let closed = false, answerSent = false, draining = false;
  let localCandidates = 0, remoteCandidates = 0;
  const outgoing: SignalMessage[] = [];
  let resolveLocalEnd!: () => void;
  const localEndSubmitted = new Promise<void>(resolve => { resolveLocalEnd = resolve; });
  let resolveChannel!: (channel: RTCDataChannel) => void, rejectChannel!: (error: unknown) => void;
  let readyChannel: RTCDataChannel | null = null;
  let pairingExpected: PairingExpectation | null = null;
  let verifiedApprovalEnvelope: string | null = null;
  let proofStarted = false;
  let proofReady: Promise<void> | null = null;
  let channelSeen = false;
  const channelReady = new Promise<RTCDataChannel>((resolve, reject) => {
    resolveChannel = resolve; rejectChannel = reject;
  });
  // Rejections before the caller awaits channelReady are still handled.
  void channelReady.catch(() => {});
  let source: ReturnType<typeof createRunnerOutputSource> | null = null;
  const close = (reason: unknown = new Error('runner_connection_closed')) => {
    if (closed) return;
    closed = true; clearTimeout(timer); lifetime.abort(reason); outgoing.length = 0;
    try { try { transport?.dispose(); } finally { source?.dispose(); } }
    finally { peer.close(); rejectChannel(reason); }
  };
  const fail = (error: unknown) => {
    if (closed) return;
    try { source?.reportUnavailable('runner_follow_failed'); }
    finally { close(error); }
  };
  const failPeer = (error: unknown) => {
    if (closed) return;
    try { source?.reportUnavailable('runner_peer_closed'); }
    finally { close(error); }
  };
  linked.addEventListener('abort', () => fail(linked.reason), {once: true});
  const networkLoss = paired ? watchNetworkHandoff(peer, linked) : undefined;
  peer.addEventListener('connectionstatechange', () => {
    if (peer.connectionState === 'failed' || peer.connectionState === 'closed') failPeer(new Error('runner_peer_closed'));
  });
  peer.addEventListener('datachannel', event => {
    if (channelSeen || event.channel.label !== 'terminal-output') {
      event.channel.close(); fail(new Error('runner_channel_invalid')); return;
    }
    channelSeen = true;
    if (!paired) {
      try {
        const outputProtocol: RunnerOutputProtocol = options.protocol === 'legacy-exact'
          ? {protocol: 'legacy-exact', session: options.session!}
          : {protocol: 'inventory-v2', chooseSession: options.selectSession!, signal: linked};
        source = createRunnerOutputSource(event.channel, outputProtocol, effectiveRequestScoped);
      } catch (error) { event.channel.close(); fail(error); return; }
    }
    const ready = () => { readyChannel = event.channel; if (answerSent) startChannel(event.channel); };
    if (event.channel.readyState === 'open') ready();
    else event.channel.addEventListener('open', ready, {once: true});
    event.channel.addEventListener('close', () => fail(new Error('runner_channel_closed')), {once: true});
  });
  const startChannel = (channel: RTCDataChannel) => {
    if (!paired) { resolveChannel(channel); return; }
    if (proofStarted || !pairingExpected) return;
    proofStarted = true;
    proofReady = awaitBrowserPairingProof({channel, expected: pairingExpected,
      ...(options.pairing.retainedApproval === undefined ? {} : {retainedApproval: options.pairing.retainedApproval}),
      signal: linked}).then(handoff => {
      verifiedApprovalEnvelope = handoff.approvalEnvelope;
      // The runner has committed its new approval and may still need a separate
      // owner grant before it sends inventory. Persist the verified renewal now.
      // Attach output synchronously so incoming frames remain ordered.
      const renewed = !linked.aborted && options.saveRenewedApproval
        ? options.saveRenewedApproval(handoff.approvalEnvelope).catch(() => false) : undefined;
      source = handoff.attachOutput({protocol: 'inventory-v2', signal: linked,
        async chooseSession(sessions, signal) {
          // Only a verified pairing can enter the longer, idle sidebar phase.
          if (signal.aborted || !handoff.approvalEnvelope) return null;
          if (renewed && !await renewed) return null;
          if (options.saveVerifiedApproval && !await options.saveVerifiedApproval(handoff.approvalEnvelope))
            return null;
          if (signal.aborted) return null;
          clearTimeout(timer);
          timer = setTimeout(expire, 15 * 60_000);
          const chosen = await options.selectSession!(sessions, signal);
          if (!closed && !signal.aborted) {
            clearTimeout(timer);
            timer = setTimeout(expire, MAX_ATTEMPT_MS);
          }
          return chosen;
        }},
        effectiveRequestScoped);
    });
    void proofReady.catch(fail);
    resolveChannel(channel);
  };
  const drain = async () => {
    if (draining || !answerSent || closed) return;
    draining = true;
    try {
      while (outgoing.length && !closed) {
        const message = outgoing.shift()!;
        // A lost submission response is uncertain. Never re-send this sequence.
        await withAbort(signaling.submit(sent, message, linked), linked);
        sent++;
        if (message.kind === 'end') resolveLocalEnd();
      }
    } catch (error) { fail(error); }
    finally { draining = false; if (outgoing.length && !closed) void drain(); }
  };
  peer.addEventListener('icecandidate', event => {
    if (closed) return;
    try {
      if (event.candidate) {
        const message = localCandidateToSignal(event.candidate.toJSON());
        if (!message) return;
        if (++localCandidates > 32) throw new TypeError('runner_ice_limit');
        outgoing.push(message);
      } else outgoing.push({version: 1, kind: 'end'});
      if (outgoing.length > 33) throw new TypeError('runner_ice_limit');
      void drain();
    } catch (error) { fail(error); }
  });
  const apply = async (event: SignalEvent) => {
    if (!Number.isSafeInteger(event.sequence) || event.sequence !== after + 1) throw new TypeError('runner_signal_sequence');
    const message = parseSignalMessage(event.message);
    if (!offerSeen) {
      if (event.sequence !== 0 || message.kind !== 'description' || message.role !== 'offer')
        throw new TypeError('runner_offer_missing');
      const offer = descriptionToSdp(message);
      const offeredPin = paired ? runnerSdpFingerprint(offer.sdp!) : pin;
      const answer = await answerPinnedRunnerOffer(peer, offer, offeredPin!);
      if (!answer.sdp || sdpPin(answer.sdp) !== ownPin) throw new TypeError('browser_answer_pin_mismatch');
      const outbound = localAnswerToDescription(answer.sdp, paired ? {
        attempt_nonce: encodeBase64url32(attemptNonce!),
        ...(options.pairing.retainedApproval === undefined ?
          {pairing_challenge: encodeBase64url32(pairingChallenge!)} : {}),
      } : undefined);
      if (paired) pairingExpected = {
        runnerPublicKey: pairingKey!, account: options.pairing.account,
        registration: selection.registrationId, runner: selection.runnerId,
        browserFingerprint: pinBytes(ownPin), runnerFingerprint: pinBytes(offeredPin!),
        pairingChallenge: pairingChallenge!, attemptNonce: attemptNonce!,
        offerSdp: offer.sdp!, answerSdp: descriptionToSdp(outbound).sdp!,
        nowSeconds: Math.floor(Date.now() / 1000), certificateExpiresMs: options.browserCertificate.expires,
      };
      // Exactly one answer submission. An uncertain response closes this attempt.
      await withAbort(signaling.submit(0, outbound, linked), linked);
      sent = 1; answerSent = true; offerSeen = true;
      if (readyChannel) startChannel(readyChannel);
      void drain();
    } else if (message.kind === 'candidate' && !remoteEnd) {
      if (++remoteCandidates > 32) throw new TypeError('runner_ice_limit');
      await peer.addIceCandidate(signalToCandidate(message));
    } else if (message.kind === 'end' && !remoteEnd) {
      remoteEnd = true; await peer.addIceCandidate(null);
    } else throw new TypeError('runner_signal_unexpected');
    after = event.sequence;
  };
  const poll = async () => {
    while (!closed && !remoteEnd) {
      const events = await withAbort(signaling.receive(after, linked), linked);
      if (!Array.isArray(events) || events.length > 34) throw new TypeError('runner_signal_batch');
      for (const event of events) await apply(event);
      if (!events.length) await sleep(100, linked);
    }
  };
  void poll().catch(fail);
  try {
    const channel = await channelReady;
    if (proofReady) await withAbort(proofReady, linked);
    const activeSource = source as ReturnType<typeof createRunnerOutputSource> | null;
    if (closed || channel.readyState !== 'open' || !activeSource) throw new Error('runner_channel_unavailable');
    const session = await withAbort(activeSource.ready, linked);
    await withAbort(localEndSubmitted, linked);
    if (paired && !verifiedApprovalEnvelope) throw new Error('browser_pairing_approval_missing');
    let uploads: ReturnType<typeof createRunnerUpload> | undefined;
    let documents: ReturnType<typeof createDocumentReader> | undefined;
    if (directScoped) {
      scopedInventory = createRunnerInventoryControl(channel, session, selection.id, linked);
      activeSource.attachControl({
        receive(text) {
          let envelope: unknown;
          try { envelope = JSON.parse(text); } catch { return false; }
          if (uploads && envelope && typeof envelope === 'object' && !Array.isArray(envelope) &&
              uploads.receive(envelope as Record<string, unknown>)) return true;
          if (documents && envelope && typeof envelope === 'object' && !Array.isArray(envelope) &&
              documents.receive(envelope as Record<string, unknown>)) return true;
          if (envelope && typeof envelope === 'object' && !Array.isArray(envelope) &&
              (envelope as Record<string, unknown>).v === 3 &&
              typeof (envelope as Record<string, unknown>).t === 'string' &&
              ((envelope as Record<string, unknown>).t as string).startsWith('inventory_snapshot_v1_'))
            return scopedInventory!.receive(text);
          return interactiveControl?.receive(text) ?? false;
        },
        close() { uploads?.close(); documents?.close(); scopedInventory?.close(); interactiveControl?.close(); },
      });
    }
    transport = createReadOnlyRemoteTransport(activeSource);
    clearTimeout(timer);
    return {transport, session, close: () => close(),
      get requestUpload() {
        return interactiveControl?.state === 'granted' ? uploads?.request : undefined;
      },
      get requestDocument() {
        return interactiveControl?.state === 'granted' ? documents?.request : undefined;
      },
      ...(verifiedApprovalEnvelope && networkLoss ? {verifiedApprovalEnvelope, networkLoss} : {}), ...(paired ? {
      requestInteractive: async (consentSignal: AbortSignal) => {
        if (closed || consentSignal.aborted) throw new Error('runner_interactive_unavailable');
        // Claim the one possible control before constructing it. A duplicate must
        // never close the DataChannel already owned by the first request.
        if (interactiveClaimed) throw new Error('runner_interactive_already_requested');
        interactiveClaimed = true;
        const control = createRunnerInteractiveControl(channel, session,
          AbortSignal.any([linked, consentSignal]));
        try {
          if (directScoped) {
            interactiveControl = control;
          } else activeSource.attachControl(control);
          if (!await control.request()) throw new Error('runner_interactive_refused');
          if (directScoped && (channel.protocol === DOCUMENT_PROTOCOL || channel.protocol === UPLOAD_PROTOCOL)) {
            const lifetime = AbortSignal.any([linked, consentSignal]);
            documents = createDocumentReader(channel, session, lifetime);
            if (channel.protocol === UPLOAD_PROTOCOL) uploads = createRunnerUpload(channel, session, lifetime);
          }
          return control;
        } catch (error) { control.close(); throw error; }
      },
    } : {})};
  } catch (error) { fail(error); throw error; }
}
