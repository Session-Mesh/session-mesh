// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {exact, parseJsonStrict} from './demo-view-contract.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const prefix = encoder.encode('mesh-pairing\0');
const MAX_ENVELOPE_BYTES = 2048;
const MAX_APPROVAL_SECONDS = 7 * 86400;

/** Labels signed into pairing evidence: exact UTF-8, one to 255 bytes, no controls. */
export const validPairingLabel = (value: unknown): value is string => {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return false;
  const bytes = encoder.encode(value);
  return bytes.length >= 1 && bytes.length <= 255 && decoder.decode(bytes) === value;
};

export type ApprovalInput = Readonly<{
  runnerPublicKey: Uint8Array;
  account: string;
  registration: string;
  runner: string;
  browserFingerprint: Uint8Array;
  pairingChallenge: Uint8Array;
  issued: number;
  expiry: number;
}>;
export type AttestationInput = Readonly<{
  approvalInputSha256: Uint8Array;
  attemptNonce: Uint8Array;
  runnerFingerprint: Uint8Array;
  browserFingerprint: Uint8Array;
  offerSha256: Uint8Array;
  answerSha256: Uint8Array;
}>;
export type SignedEnvelope =
  | Readonly<{kind: 'pairing_approval_v1'; input: Uint8Array; signature: Uint8Array; approval: ApprovalInput}>
  | Readonly<{kind: 'pairing_attestation_v1'; input: Uint8Array; signature: Uint8Array; attestation: AttestationInput}>;
export type PairingExpectation = Readonly<{
  runnerPublicKey: Uint8Array;
  account: string;
  registration: string;
  runner: string;
  browserFingerprint: Uint8Array;
  runnerFingerprint: Uint8Array;
  pairingChallenge: Uint8Array;
  attemptNonce: Uint8Array;
  offerSdp: string;
  answerSdp: string;
  nowSeconds: number;
  certificateExpiresMs: number;
}>;

const fail = (): never => { throw new TypeError('pairing_v1_invalid'); };
const fixed = (value: Uint8Array, length: number): Uint8Array => {
  if (!(value instanceof Uint8Array) || value.length !== length) fail();
  return Uint8Array.from(value);
};
const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { result.set(part, at); at += part.length; }
  return result;
};
const text = (value: string): Uint8Array => {
  if (!validPairingLabel(value)) fail();
  const bytes = encoder.encode(value);
  return concat([Uint8Array.of(0, bytes.length), bytes]);
};
/** Use the same lossless wire encoding check before asking for local consent. */
export function validPairingLabel(value: unknown): value is string {
  try { text(value as string); return true; }
  catch { return false; }
}
const seconds = (value: number): Uint8Array => {
  if (!Number.isSafeInteger(value) || value < 0) fail();
  const result = new Uint8Array(8);
  new DataView(result.buffer).setBigUint64(0, BigInt(value));
  return result;
};
const header = (kind: 1 | 2): Uint8Array => concat([prefix, Uint8Array.of(1, kind)]);

export function encodeApprovalInput(value: ApprovalInput): Uint8Array {
  return concat([header(1), fixed(value.runnerPublicKey, 32), text(value.account),
    text(value.registration), text(value.runner), fixed(value.browserFingerprint, 32),
    fixed(value.pairingChallenge, 32), seconds(value.issued), seconds(value.expiry)]);
}

export function encodeAttestationInput(value: AttestationInput): Uint8Array {
  return concat([header(2), fixed(value.approvalInputSha256, 32), fixed(value.attemptNonce, 32),
    fixed(value.runnerFingerprint, 32), fixed(value.browserFingerprint, 32),
    fixed(value.offerSha256, 32), fixed(value.answerSha256, 32)]);
}

class Reader {
  at = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) { this.bytes = bytes; }
  take(length: number): Uint8Array {
    if (this.at + length > this.bytes.length) fail();
    const result = this.bytes.slice(this.at, this.at + length);
    this.at += length;
    return result;
  }
  text(): string {
    const size = this.take(2), length = (size[0]! << 8) | size[1]!;
    if (length < 1 || length > 255) fail();
    let value: string;
    try { value = decoder.decode(this.take(length)); } catch { return fail(); }
    if (/[\x00-\x1f\x7f]/.test(value)) fail();
    return value;
  }
  seconds(): number {
    const bytes = this.take(8);
    const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail();
    return Number(value);
  }
  done(): void { if (this.at !== this.bytes.length) fail(); }
}
const readHeader = (reader: Reader, kind: 1 | 2) => {
  const bytes = reader.take(prefix.length + 2);
  if (!prefix.every((byte, index) => byte === bytes[index]) ||
      bytes[prefix.length] !== 1 || bytes[prefix.length + 1] !== kind) fail();
};

export function parseApprovalInput(input: Uint8Array): ApprovalInput {
  if (!(input instanceof Uint8Array) || input.length > 1024) fail();
  const reader = new Reader(input);
  readHeader(reader, 1);
  const approval = {
    runnerPublicKey: reader.take(32), account: reader.text(), registration: reader.text(),
    runner: reader.text(), browserFingerprint: reader.take(32), pairingChallenge: reader.take(32),
    issued: reader.seconds(), expiry: reader.seconds(),
  };
  reader.done();
  return approval;
}

export function parseAttestationInput(input: Uint8Array): AttestationInput {
  if (!(input instanceof Uint8Array) || input.length > 1024) fail();
  const reader = new Reader(input);
  readHeader(reader, 2);
  const attestation = {
    approvalInputSha256: reader.take(32), attemptNonce: reader.take(32),
    runnerFingerprint: reader.take(32), browserFingerprint: reader.take(32),
    offerSha256: reader.take(32), answerSha256: reader.take(32),
  };
  reader.done();
  return attestation;
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unbase64url = (value: string, length: number): Uint8Array => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) ||
      value.length !== Math.ceil(length * 8 / 6)) fail();
  let raw: string;
  try { raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)); }
  catch { return fail(); }
  const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
  if (bytes.length !== length || base64url(bytes) !== value) fail();
  return bytes;
};
export const canonicalBase64url32 = (value: string): boolean => {
  try { unbase64url(value, 32); return true; } catch { return false; }
};
export const decodeBase64url32 = (value: string): Uint8Array => unbase64url(value, 32);
export const encodeBase64url32 = (value: Uint8Array): string => base64url(fixed(value, 32));

export function encodeSignedEnvelope(kind: SignedEnvelope['kind'], input: Uint8Array,
  signature: Uint8Array): string {
  if (kind === 'pairing_approval_v1') parseApprovalInput(input);
  else if (kind === 'pairing_attestation_v1') parseAttestationInput(input);
  else fail();
  const result = JSON.stringify({kind, input: base64url(input), signature: base64url(fixed(signature, 64))});
  if (encoder.encode(result).length > MAX_ENVELOPE_BYTES) fail();
  return result;
}

export function parseSignedEnvelope(source: string): SignedEnvelope {
  if (typeof source !== 'string' || encoder.encode(source).length > MAX_ENVELOPE_BYTES) fail();
  let raw: unknown;
  try { raw = parseJsonStrict(source); } catch { return fail(); }
  if (!exact(raw, ['kind', 'input', 'signature'])) fail();
  const fields = raw as Record<string, unknown>;
  if (typeof fields.input !== 'string' || typeof fields.signature !== 'string') fail();
  const inputText = fields.input as string;
  const signature = unbase64url(fields.signature as string, 64);
  if (fields.kind === 'pairing_approval_v1') {
    const input = unbase64url(inputText, base64urlInputLength(inputText));
    return {kind: fields.kind, input, signature, approval: parseApprovalInput(input)};
  }
  if (fields.kind === 'pairing_attestation_v1') {
    const input = unbase64url(inputText, base64urlInputLength(inputText));
    return {kind: fields.kind, input, signature, attestation: parseAttestationInput(input)};
  }
  return fail();
}

// Approval inputs are variable length; attestation inputs are fixed. Derive the decoded
// byte count only after bounding the outer frame, then re-encode to prove canonical form.
function base64urlInputLength(value: string): number {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 1366) fail();
  return Math.floor(value.length * 3 / 4);
}

export function encodePairingReadyFrame(nonce: Uint8Array): string {
  return JSON.stringify({kind: 'pairing_ready_v1', attempt_nonce: encodeBase64url32(nonce)});
}
export function parsePairingReadyFrame(source: string, expectedNonce: Uint8Array): void {
  if (typeof source !== 'string' || encoder.encode(source).length > 256) fail();
  let raw: unknown;
  try { raw = parseJsonStrict(source); } catch { return fail(); }
  if (!exact(raw, ['kind', 'attempt_nonce'])) fail();
  const fields = raw as Record<string, unknown>;
  if (fields.kind !== 'pairing_ready_v1' || typeof fields.attempt_nonce !== 'string') fail();
  const nonce = decodeBase64url32(fields.attempt_nonce as string);
  if (!equalBytes(nonce, fixed(expectedNonce, 32))) fail();
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a[i]! ^ b[i]!;
  return mismatch === 0;
}
const ownedBuffer = (bytes: Uint8Array): ArrayBuffer => Uint8Array.from(bytes).buffer;
export async function sha256Bytes(bytes: Uint8Array, subtle: SubtleCrypto = crypto.subtle): Promise<Uint8Array> {
  return new Uint8Array(await subtle.digest('SHA-256', ownedBuffer(bytes)));
}
export async function verifySignedEnvelope(envelope: SignedEnvelope, publicKey: Uint8Array,
  subtle: SubtleCrypto = crypto.subtle): Promise<boolean> {
  const key = await subtle.importKey('raw', ownedBuffer(fixed(publicKey, 32)), 'Ed25519', false, ['verify']);
  return subtle.verify('Ed25519', key, ownedBuffer(fixed(envelope.signature, 64)), ownedBuffer(envelope.input));
}

export function approvalActive(approval: ApprovalInput, nowSeconds: number, certificateExpiresMs: number): boolean {
  return Number.isSafeInteger(nowSeconds) && Number.isFinite(certificateExpiresMs) &&
    approval.issued <= nowSeconds && nowSeconds < approval.expiry &&
    approval.expiry - approval.issued > 0 && approval.expiry - approval.issued <= MAX_APPROVAL_SECONDS &&
    approval.expiry <= Math.floor(certificateExpiresMs / 1000);
}

/** Local evidence is authoritative; rendezvous metadata supplies none of these expectations. */
export async function verifyPairingEvidence(approvalText: string, attestationText: string,
  expected: PairingExpectation, subtle: SubtleCrypto = crypto.subtle): Promise<ApprovalInput> {
  // Callers own this object and its byte arrays; never mix values across awaits.
  const observed: PairingExpectation = {
    account: expected.account, registration: expected.registration, runner: expected.runner,
    runnerPublicKey: fixed(expected.runnerPublicKey, 32),
    browserFingerprint: fixed(expected.browserFingerprint, 32),
    runnerFingerprint: fixed(expected.runnerFingerprint, 32),
    pairingChallenge: fixed(expected.pairingChallenge, 32),
    attemptNonce: fixed(expected.attemptNonce, 32),
    offerSdp: expected.offerSdp, answerSdp: expected.answerSdp,
    nowSeconds: expected.nowSeconds, certificateExpiresMs: expected.certificateExpiresMs,
  };
  const approvalValue = parseSignedEnvelope(approvalText);
  const attestationValue = parseSignedEnvelope(attestationText);
  if (approvalValue.kind !== 'pairing_approval_v1' || attestationValue.kind !== 'pairing_attestation_v1') fail();
  const approval = approvalValue as Extract<SignedEnvelope, {kind: 'pairing_approval_v1'}>;
  const attestation = attestationValue as Extract<SignedEnvelope, {kind: 'pairing_attestation_v1'}>;
  const runnerKey = observed.runnerPublicKey;
  if (!await verifySignedEnvelope(approval, runnerKey, subtle) ||
      !await verifySignedEnvelope(attestation, runnerKey, subtle)) fail();
  const record = approval.approval, witness = attestation.attestation;
  if (!equalBytes(record.runnerPublicKey, runnerKey) || record.account !== observed.account ||
      record.registration !== observed.registration || record.runner !== observed.runner ||
      !equalBytes(record.browserFingerprint, observed.browserFingerprint) ||
      !equalBytes(record.pairingChallenge, observed.pairingChallenge) ||
      !approvalActive(record, observed.nowSeconds, observed.certificateExpiresMs) ||
      !equalBytes(witness.approvalInputSha256, await sha256Bytes(approval.input, subtle)) ||
      !equalBytes(witness.attemptNonce, observed.attemptNonce) ||
      !equalBytes(witness.runnerFingerprint, observed.runnerFingerprint) ||
      !equalBytes(witness.browserFingerprint, observed.browserFingerprint) ||
      !equalBytes(witness.offerSha256, await sha256Bytes(encoder.encode(observed.offerSdp), subtle)) ||
      !equalBytes(witness.answerSha256, await sha256Bytes(encoder.encode(observed.answerSdp), subtle))) fail();
  return record;
}
