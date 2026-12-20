// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {UnapprovedPrompt} from './managed-v1-consent.ts';

const MANAGED_DIAGNOSTIC_CODES = new Set([
  'runner_credential_unavailable',
  'data_channel_closed', 'session_selection_timeout', 'session_selection_invalid', 'pairing_selection_invalid',
  'managed_config_invalid', 'local_fingerprint_mismatch', 'remote_fingerprint_unavailable',
  'remote_fingerprint_mismatch', 'candidate_address_refused', 'too_many_remote_candidates',
  'candidate_before_answer', 'answer_invalid', 'answer_timeout', 'signal_sequence_invalid',
  'data_channel_unavailable', 'pty_inventory_reply_invalid', 'session_incarnation_unavailable',
  'pty_inventory_connect_failed', 'pty_inventory_send_failed', 'pty_inventory_read_failed',
  'pty_inventory_timeout', 'session_inventory_channel_send_failed',
]);

/** Return only fixed diagnostic labels, never an arbitrary peer or library message. */
export function managedDiagnosticCode(error: unknown): string {
  if (error instanceof UnapprovedPrompt) return error.diagnostic;
  const code = error instanceof Error ? error.message : undefined;
  return typeof code === 'string' && MANAGED_DIAGNOSTIC_CODES.has(code) ? code : 'library_error';
}
