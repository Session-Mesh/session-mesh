(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The typed refusals of the project readers: what [projectartifacts.Refusal]
    and [projectissues] carry as a [status] and a [code] string. A code is a
    closed variant, so a reader cannot answer a code that the wire contract
    does not list. *)

type status = Refused | Unsupported | Stale | Failed | Unavailable | Cancelled | Busy

type code =
  (* artifacts *)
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
  (* issues *)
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

val v : status -> code -> t
val status_string : status -> string

val code_string : code -> string
(** The wire text, for example [Producer_output_limit] is
    ["producer-output-limit"]. *)
