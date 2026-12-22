// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {CoordinationError, InvitationHttpError} from '../../static/runner-coordination-client.ts';
import {UnapprovedPrompt} from './managed-v1-consent.ts';

const MANAGED_DIAGNOSTIC_CODES = new Set([
  'runner_credential_unavailable', 'coordination_invite_failed_outcome_unknown', 'coordination_invite_response_invalid',
  'pairing_denied', 'pairing_peer_certificate_invalid', 'pairing_scope_invalid', 'pairing_answer_invalid',
  'pairing_local_approval_invalid', 'pairing_channel_closed', 'pairing_channel_failed',
  'pairing_proof_invalid', 'pairing_proof_cancelled', 'pairing_proof_timeout', 'pairing_proof_send_failed',
  'pairing_ready_invalid', 'pairing_handoff_invalid',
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
  if (error instanceof CoordinationError && error.operation === 'invite' && error.cause instanceof InvitationHttpError) {
    switch (error.cause.diagnostic) {
      case 'invite_gateway_unavailable': return 'invite_gateway_unavailable';
      case 'invite_access_refused': return 'invite_access_refused';
      default: return 'invite_http_error';
    }
  }
  if (error instanceof UnapprovedPrompt) return error.diagnostic;
  const code = error instanceof Error ? error.message : undefined;
  return typeof code === 'string' && MANAGED_DIAGNOSTIC_CODES.has(code) ? code : 'library_error';
}
