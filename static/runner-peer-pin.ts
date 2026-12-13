// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

const SHA256_PIN = /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i;
const NORMALIZED_SHA256_PIN = /^[0-9a-f]{64}$/i;

function normalized(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!SHA256_PIN.test(value) && !NORMALIZED_SHA256_PIN.test(value)) throw new TypeError('invalid_runner_pin');
  return value.replaceAll(':', '').toUpperCase();
}

/** Selects an authenticated pairing pin, requiring agreement with any operator pin. */
export function resolveManagedRemoteFingerprint(
  configuredPin: string | undefined,
  acceptedBrowserPin: string | null,
): string {
  const configured = normalized(configuredPin);
  const accepted = normalized(acceptedBrowserPin);
  if (configured !== null && accepted !== null && configured !== accepted) throw new TypeError('runner_pin_mismatch');
  const resolved = accepted ?? configured;
  if (resolved === null) throw new TypeError('runner_pin_missing');
  return resolved;
}
