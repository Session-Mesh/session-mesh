// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {exact, parseJsonStrict} from './demo-view-contract.ts';
import {canonicalBase64url32, encodeBase64url32, encodeSignedEnvelope, parseSignedEnvelope} from './local-pairing-v1.ts';

const encoder = new TextEncoder();
const request = 'browser_renewal_request_v1';
const challenge = 'browser_renewal_challenge_v1';
type Binding = Readonly<{id: string; approval_sha256: string}>;
export type RenewalMessage = Binding & (Readonly<{kind: typeof request}> |
  Readonly<{kind: typeof challenge; pairing_challenge: string}>);

function invalid(): never { throw new TypeError('invalid_browser_renewal'); }

/** Correlation only. The caller must independently verify the signed association and peer. */
export async function approvalDigest(source: string): Promise<string> {
  const parsed = parseSignedEnvelope(source);
  if (parsed.kind !== 'pairing_approval_v1') return invalid();
  const canonical = encodeSignedEnvelope(parsed.kind, parsed.input, parsed.signature);
  return encodeBase64url32(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonical))));
}

/** Separate from SDP. No decoded message grants access or extends approval. */
export function parseRenewal(bytes: Uint8Array, direction: RenewalMessage['kind'], expected: Binding): RenewalMessage {
  const message = decodeRenewal(bytes, direction, expected.id);
  if (message.approval_sha256 !== expected.approval_sha256) return invalid();
  return message;
}

/** The runner looks up the claimed digest in its own signed records before replying. */
export function readRenewalRequest(bytes: Uint8Array, selectionId: string): Binding {
  return decodeRenewal(bytes, request, selectionId);
}

function decodeRenewal(bytes: Uint8Array, direction: RenewalMessage['kind'], selectionId: string): RenewalMessage {
  if (bytes.byteLength > 512) return invalid();
  let row: unknown;
  try { row = parseJsonStrict(new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes)); }
  catch { return invalid(); }
  const keys = ['kind', 'id', 'approval_sha256'];
  if (direction === challenge) keys.push('pairing_challenge');
  if (!exact(row, keys) || row.kind !== direction ||
      typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.id) || row.id !== selectionId ||
      typeof row.approval_sha256 !== 'string' || !canonicalBase64url32(row.approval_sha256)) return invalid();
  const binding = {id: row.id, approval_sha256: row.approval_sha256};
  if (direction === request) return Object.freeze({kind: request, ...binding});
  if (direction !== challenge || typeof row.pairing_challenge !== 'string' ||
      !canonicalBase64url32(row.pairing_challenge)) return invalid();
  return Object.freeze({kind: challenge, ...binding, pairing_challenge: row.pairing_challenge});
}
