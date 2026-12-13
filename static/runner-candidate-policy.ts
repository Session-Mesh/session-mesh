// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {isIP} from 'node:net';

export const MAX_REMOTE_CANDIDATES = 32;
const MAX_PRIVATE_CIDRS = 16;
type Ip = {version: 4 | 6; value: bigint; bits: 32 | 128};
type Cidr = Ip & {prefix: number};

function parseIp(value: string): Ip | null {
  if (isIP(value) === 4) {
    const bytes = value.split('.').map(Number);
    if (bytes.length !== 4 || bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) return null;
    return {version: 4, bits: 32, value: bytes.reduce((n, byte) => (n << 8n) | BigInt(byte), 0n)};
  }
  if (isIP(value) !== 6 || value.includes('%') || value.includes('.')) return null;
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] => half ? half.split(':').map(part => {
    if (!/^[\da-f]{1,4}$/i.test(part)) throw new TypeError('invalid_ip');
    return Number.parseInt(part, 16);
  }) : [];
  try {
    const left = parseHalf(halves[0] ?? ''), right = parseHalf(halves[1] ?? '');
    const missing = 8 - left.length - right.length;
    if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
    const words = [...left, ...Array(missing).fill(0), ...right];
    return {version: 6, bits: 128, value: words.reduce((n, word) => (n << 16n) | BigInt(word), 0n)};
  } catch { return null; }
}

function mask(bits: number, prefix: number): bigint {
  return prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
}

function inRange(ip: Ip, address: bigint, prefix: number): boolean {
  return ip.version === (ip.bits === 32 ? 4 : 6) && (ip.value & mask(ip.bits, prefix)) === address;
}

function parsePrivateCidr(value: unknown): Cidr | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const match = /^(.*)\/(0|[1-9][0-9]{0,2})$/.exec(value);
  if (!match) return null;
  const ip = parseIp(match[1]!);
  const prefix = Number(match[2]);
  if (!ip || prefix > ip.bits || (ip.value & mask(ip.bits, prefix)) !== ip.value) return null;
  const privateBase = ip.version === 4
    ? [[0x0a000000n, 8], [0xac100000n, 12], [0xc0a80000n, 16]] as const
    : [[0xfc000000000000000000000000000000n, 7]] as const;
  if (!privateBase.some(([base, basePrefix]) => prefix >= basePrefix && inRange(ip, base, basePrefix))) return null;
  return {...ip, prefix};
}

/** Validate a small allowlist. Only RFC 1918 IPv4 and IPv6 ULA ranges can be enabled. */
export function validatePrivateCandidateCidrs(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PRIVATE_CIDRS) throw new TypeError('invalid_private_candidate_cidrs');
  const seen = new Set<string>();
  for (const entry of value) {
    const parsed = parsePrivateCidr(entry);
    if (!parsed || seen.has(entry as string)) throw new TypeError('invalid_private_candidate_cidrs');
    seen.add(entry as string);
  }
  return [...seen];
}

const BLOCKED_V4: readonly (readonly [bigint, number])[] = [
  [0x00000000n, 8], [0x0a000000n, 8], [0x64400000n, 10], [0x7f000000n, 8],
  [0xa9fe0000n, 16], [0xac100000n, 12], [0xc0000000n, 24], [0xc0000200n, 24],
  [0xc0a80000n, 16], [0xc6120000n, 15], [0xc6336400n, 24], [0xcb007100n, 24],
  [0xe0000000n, 4], [0xf0000000n, 4],
];
const BLOCKED_V6: readonly (readonly [bigint, number])[] = [
  [0n, 128], [1n, 128], [0xfc000000000000000000000000000000n, 7],
  [0x00640000000000000000000000000000n, 64], [0x20010000000000000000000000000000n, 23],
  [0x20010db8000000000000000000000000n, 32], [0xfe800000000000000000000000000000n, 10],
  [0xff000000000000000000000000000000n, 8],
];

/** Returns false for private/special destinations unless explicitly covered by a validated CIDR. */
export function candidateAddressAllowed(address: string, configuredCidrs: readonly string[] = []): boolean {
  const ip = parseIp(address);
  if (!ip) return false;
  const blocked = (ip.version === 4 ? BLOCKED_V4 : BLOCKED_V6)
    .some(([network, prefix]) => inRange(ip, network, prefix));
  if (!blocked) return true;
  return configuredCidrs.some(value => {
    const cidr = parsePrivateCidr(value);
    return cidr !== null && cidr.version === ip.version && inRange(ip, cidr.value, cidr.prefix);
  });
}

export function createRemoteCandidateGuard(configuredCidrs: readonly string[]) {
  let count = 0;
  return (address: string): 'accepted' | 'too_many' | 'address_refused' => {
    if (count >= MAX_REMOTE_CANDIDATES) return 'too_many';
    count++;
    return candidateAddressAllowed(address, configuredCidrs) ? 'accepted' : 'address_refused';
  };
}
