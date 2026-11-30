(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type status = Refused | Unsupported | Stale | Failed | Unavailable | Cancelled | Busy

type code =
  | Unsafe_source
  | Source_unavailable
  | Native_unavailable
  | Native_refused
  | Context_changed
  | Source_disabled
  | Unknown_source
  | Artifact_selector_unavailable
  | Roster_runtime_unavailable
  | Producer_output_limit
  | Producer_refused
  | Producer_invalid
  | Producer_context_mismatch
  | Roadmap_task_required
  | Roadmap_task_unavailable
  | Roadmap_changed
  | Selector_mismatch
  | Artifact_capability_unavailable
  | Stale_reference
  | Reader_capacity
  | Reader_deadline
  | Reader_disconnected
  | Reader_invalid
  | Result_capacity
  | Issue_provider_unavailable
  | Issue_source_unavailable
  | Issue_cli_unavailable
  | Issue_read_unavailable
  | Source_changed
  | Issue_reader_busy
  | Issue_reader_deadline
  | Issue_reader_disconnected
  | Issue_reader_invalid
  | Issue_result_capacity

type t = { status : status; code : code }

let v status code = { status; code }

let status_string = function
  | Refused -> "refused"
  | Unsupported -> "unsupported"
  | Stale -> "stale"
  | Failed -> "failed"
  | Unavailable -> "unavailable"
  | Cancelled -> "cancelled"
  | Busy -> "busy"

let code_string = function
  | Unsafe_source -> "unsafe-source"
  | Source_unavailable -> "source-unavailable"
  | Native_unavailable -> "native-unavailable"
  | Native_refused -> "native-refused"
  | Context_changed -> "context-changed"
  | Source_disabled -> "source-disabled"
  | Unknown_source -> "unknown-source"
  | Artifact_selector_unavailable -> "artifact-selector-unavailable"
  | Roster_runtime_unavailable -> "roster-runtime-unavailable"
  | Producer_output_limit -> "producer-output-limit"
  | Producer_refused -> "producer-refused"
  | Producer_invalid -> "producer-invalid"
  | Producer_context_mismatch -> "producer-context-mismatch"
  | Roadmap_task_required -> "roadmap-task-required"
  | Roadmap_task_unavailable -> "roadmap-task-unavailable"
  | Roadmap_changed -> "roadmap-changed"
  | Selector_mismatch -> "selector-mismatch"
  | Artifact_capability_unavailable -> "artifact-capability-unavailable"
  | Stale_reference -> "stale-reference"
  | Reader_capacity -> "reader-capacity"
  | Reader_deadline -> "reader-deadline"
  | Reader_disconnected -> "reader-disconnected"
  | Reader_invalid -> "reader-invalid"
  | Result_capacity -> "result-capacity"
  | Issue_provider_unavailable -> "issue-provider-unavailable"
  | Issue_source_unavailable -> "issue-source-unavailable"
  | Issue_cli_unavailable -> "issue-cli-unavailable"
  | Issue_read_unavailable -> "issue-read-unavailable"
  | Source_changed -> "source-changed"
  | Issue_reader_busy -> "issue-reader-busy"
  | Issue_reader_deadline -> "issue-reader-deadline"
  | Issue_reader_disconnected -> "issue-reader-disconnected"
  | Issue_reader_invalid -> "issue-reader-invalid"
  | Issue_result_capacity -> "issue-result-capacity"
