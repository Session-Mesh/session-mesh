// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {answerPinnedRunnerOffer} from './runner-offer-answer.ts';
import {createReadOnlyRemoteTransport} from './readonly-remote-transport.ts';
import {createRunnerOutputSource} from './runner-output-source.ts';
import type {ExactRunnerSession, RunnerOutputProtocol, RunnerSessionChooser, ScopedRunnerRequest} from './runner-output-source.ts';
import {candidateToSignal, descriptionToSdp, parseSignalMessage, sdpToDescription, signalToCandidate} from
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
export type BrowserRunnerConnection = Readonly<{transport: MeshTransport; session: ExactRunnerSession; close(): void}>;

const PIN = /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i;
const MAX_ATTEMPT_MS = 115_000;
const validRegistration = (value: string) => /^[\x21-\x7e]{1,128}$/.test(value);
const withAbort = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
  signal.addEventListener('abort', abort, {once: true});
  work.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
    error => { signal.removeEventListener('abort', abort); reject(error); });
});
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(done, ms);
  const aborted = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(signal.reason); };
  function done() { signal.removeEventListener('abort', aborted); resolve(); }
  signal.addEventListener('abort', aborted, {once: true});
});
/** v1 only carries UDP host/srflx candidates. Unsupported valid candidates are omitted. */
export const localCandidateToSignal = (candidate: RTCIceCandidateInit): SignalMessage | null => {
  const line = candidate.candidate ?? '';
  if (!line) return null;
  const parts = line.replace(/^a=/, '').split(' ');
  const grammar = /^candidate:[0-9]{1,10} 1 (udp|tcp) [0-9]{1,10} \S+ [0-9]{1,5} typ (host|srflx|prflx|relay)(?: (?:raddr|rport|generation|ufrag|network-cost|tcptype) \S+)*$/i;
  if (parts.length >= 8 && grammar.test(line.replace(/^a=/, ''))) {
    if (parts[7] === 'relay' && (!parts.includes('raddr') || !parts.includes('rport')))
      return candidateToSignal(candidate);
    if (parts[2]?.toLowerCase() === 'tcp' || parts[7] === 'relay' || parts[7] === 'prflx') return null;
  }
  return candidateToSignal(candidate);
};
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
  const {selection, signaling, signal, requestScoped} = options;
  if ((options.protocol !== 'legacy-exact' && options.protocol !== 'inventory-v2') ||
      !/^[A-Za-z0-9_-]{43}$/.test(selection.id) || !validRegistration(selection.registrationId) ||
      !validRegistration(selection.runnerId) ||
      signal.aborted || (options.protocol === 'legacy-exact' ? !options.session : !options.selectSession)) {
    throw new TypeError('runner_selection_invalid');
  }
  const lifetime = new AbortController(), deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error('runner_attempt_timeout')), MAX_ATTEMPT_MS);
  const linked = AbortSignal.any([signal, lifetime.signal, deadline.signal]);
  let pin: string | null, ownPin: string, peer: RTCPeerConnection;
  try {
    pin = await withAbort(options.resolvePin(selection, linked), linked);
    if (!pin || !PIN.test(pin) || linked.aborted) throw new TypeError('runner_pin_unavailable');
    ownPin = browserCertificateSha256(options.browserCertificate);
    peer = new RTCPeerConnection({...options.rtcConfig, certificates: [options.browserCertificate]});
  } catch (error) { clearTimeout(timer); throw error; }
  let transport: MeshTransport | null = null, after = -1, sent = 0, offerSeen = false, remoteEnd = false;
  let closed = false, answerSent = false, draining = false;
  let localCandidates = 0, remoteCandidates = 0;
  const outgoing: SignalMessage[] = [];
  let resolveChannel!: (channel: RTCDataChannel) => void, rejectChannel!: (error: unknown) => void;
  let readyChannel: RTCDataChannel | null = null;
  const channelReady = new Promise<RTCDataChannel>((resolve, reject) => {
    resolveChannel = resolve; rejectChannel = reject;
  });
  // Rejections before the caller awaits channelReady are still handled.
  void channelReady.catch(() => {});
  let source: ReturnType<typeof createRunnerOutputSource> | null = null;
  const close = (reason: unknown = new Error('runner_connection_closed')) => {
    if (closed) return;
    closed = true; clearTimeout(timer); lifetime.abort(); outgoing.length = 0;
    transport?.dispose(); source?.dispose(); peer.close();
    rejectChannel(reason);
  };
  const fail = (error: unknown) => { if (!closed) close(error); };
  const failPeer = (error: unknown) => {
    if (closed) return;
    source?.reportUnavailable('runner_peer_closed');
    close(error);
  };
  linked.addEventListener('abort', () => fail(linked.reason), {once: true});
  peer.addEventListener('connectionstatechange', () => {
    if (peer.connectionState === 'failed' || peer.connectionState === 'closed') failPeer(new Error('runner_peer_closed'));
  });
  peer.addEventListener('datachannel', event => {
    if (source || event.channel.label !== 'terminal-output') { event.channel.close(); fail(new Error('runner_channel_invalid')); return; }
    try {
      const outputProtocol: RunnerOutputProtocol = options.protocol === 'legacy-exact'
        ? {protocol: 'legacy-exact', session: options.session!}
        : {protocol: 'inventory-v2', chooseSession: options.selectSession!, signal: linked};
      source = createRunnerOutputSource(event.channel, outputProtocol, requestScoped);
    }
    catch (error) { event.channel.close(); fail(error); return; }
    const ready = () => { readyChannel = event.channel; if (answerSent) resolveChannel(event.channel); };
    if (event.channel.readyState === 'open') ready();
    else event.channel.addEventListener('open', ready, {once: true});
    event.channel.addEventListener('close', () => fail(new Error('runner_channel_closed')), {once: true});
  });
  const drain = async () => {
    if (draining || !answerSent || closed) return;
    draining = true;
    try {
      while (outgoing.length && !closed) {
        const message = outgoing.shift()!;
        // A lost submission response is uncertain. Never re-send this sequence.
        await withAbort(signaling.submit(sent, message, linked), linked);
        sent++;
      }
    } catch (error) { fail(error); }
    finally { draining = false; if (outgoing.length && !closed) void drain(); }
  };
  peer.addEventListener('icecandidate', event => {
    if (closed) return;
    try {
      if (event.candidate && ++localCandidates > 32) throw new TypeError('runner_ice_limit');
      if (event.candidate) {
        const message = localCandidateToSignal(event.candidate.toJSON());
        if (!message) return;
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
      const answer = await answerPinnedRunnerOffer(peer, offer, pin);
      if (!answer.sdp || sdpPin(answer.sdp) !== ownPin) throw new TypeError('browser_answer_pin_mismatch');
      const outbound = sdpToDescription('answer', answer.sdp);
      // Exactly one answer submission. An uncertain response closes this attempt.
      await withAbort(signaling.submit(0, outbound, linked), linked);
      sent = 1; answerSent = true; offerSeen = true;
      if (readyChannel) resolveChannel(readyChannel);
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
    const activeSource = source as ReturnType<typeof createRunnerOutputSource> | null;
    if (closed || channel.readyState !== 'open' || !activeSource) throw new Error('runner_channel_unavailable');
    const session = await withAbort(activeSource.ready, linked);
    transport = createReadOnlyRemoteTransport(activeSource);
    clearTimeout(timer);
    return {transport, session, close: () => close()};
  } catch (error) { fail(error); throw error; }
}
