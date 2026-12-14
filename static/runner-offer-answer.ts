// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

const MAX_SDP_BYTES = 256 * 1024;
const PIN = /^(?:[\da-f]{2}:){31}[\da-f]{2}$/i;

function normalizedPin(value: string): string {
  if (!PIN.test(value)) throw new TypeError('invalid_runner_pin');
  return value.toUpperCase();
}

export function runnerSdpFingerprint(sdp: string): string {
  if (new TextEncoder().encode(sdp).length > MAX_SDP_BYTES) throw new TypeError('sdp_too_large');
  const rows = sdp.split(/\r\n|\n|\r/);
  const pins = rows.filter(row => row.toLowerCase().startsWith('a=fingerprint:')).map(row => {
    const parts = row.slice('a=fingerprint:'.length).trim().split(/\s+/);
    if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'sha-256') throw new TypeError('fingerprint_unsupported');
    return normalizedPin(parts[1]!);
  });
  if (pins.length === 0 || pins.some(pin => pin !== pins[0])) throw new TypeError('fingerprint_missing_or_conflicting');
  return pins[0]!;
}

/** SDP carries no candidates: the authenticated signaling path relays them separately. */
export function withoutIceCandidates(sdp: string): string {
  if (new TextEncoder().encode(sdp).length > MAX_SDP_BYTES) throw new TypeError('sdp_too_large');
  return sdp.split(/\r\n|\n|\r/).filter(row =>
    !/^a=(?:candidate:|end-of-candidates\s*$)/i.test(row)).join('\r\n');
}

/** Accept a runner offer only after comparing its DTLS fingerprint with an independent pin. */
export async function answerPinnedRunnerOffer(
  peer: RTCPeerConnection,
  offer: RTCSessionDescriptionInit,
  expectedRunnerFingerprint: string,
): Promise<RTCSessionDescriptionInit> {
  if (offer.type !== 'offer' || typeof offer.sdp !== 'string') throw new TypeError('invalid_runner_offer');
  if (runnerSdpFingerprint(offer.sdp) !== normalizedPin(expectedRunnerFingerprint)) throw new TypeError('runner_pin_mismatch');
  if (withoutIceCandidates(offer.sdp) !== offer.sdp.replace(/\r\n|\n|\r/g, '\r\n')) {
    throw new TypeError('runner_offer_contains_candidates');
  }
  try {
    await peer.setRemoteDescription({type: 'offer', sdp: offer.sdp});
    await peer.setLocalDescription(await peer.createAnswer());
    const answer = peer.localDescription;
    if (answer?.type !== 'answer' || typeof answer.sdp !== 'string') throw new TypeError('answer_unavailable');
    runnerSdpFingerprint(answer.sdp);
    return {type: 'answer', sdp: withoutIceCandidates(answer.sdp)};
  } catch (error) {
    peer.close();
    throw error;
  }
}
