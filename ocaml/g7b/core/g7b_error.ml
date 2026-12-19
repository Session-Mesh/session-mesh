(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type status =
  | Bad_request
  | Forbidden
  | Not_found
  | Conflict
  | Payload_too_large
  | Internal_server_error
  | Service_unavailable

let code = function
  | Bad_request -> 400
  | Forbidden -> 403
  | Not_found -> 404
  | Conflict -> 409
  | Payload_too_large -> 413
  | Internal_server_error -> 500
  | Service_unavailable -> 503

let reason = function
  | Bad_request -> "Bad Request"
  | Forbidden -> "Forbidden"
  | Not_found -> "Not Found"
  | Conflict -> "Conflict"
  | Payload_too_large -> "Request Entity Too Large"
  | Internal_server_error -> "Internal Server Error"
  | Service_unavailable -> "Service Unavailable"

type http_class = Plain | Host_not_reached | Host_bad_reply | Creation_uncertain | Gemini_settings_refused | Released_stale_interrupt | Json_refusal
type http = { status : status; text : string option; cls : http_class }

let text_of h =
  match h.text with Some t -> t | None -> Printf.sprintf "%d: %s" (code h.status) (reason h.status)

type t =
  | Http of http
  | Cancelled
  | Crash of string
  | Os_error of string
  | Whole_session_only of string
  | Accounts_unavailable of { message : string; code : string option }
  | Switch_undone of {
      name : string;
      code : string;
      reason : string;
      target_copy_remains : bool;
      target_copy_uncertain : bool;
    }
  | Recovery_failed of {
      name : string;
      code : string;
      message : string;
      target_copy_remains : bool;
      target_copy_uncertain : bool;
    }
  | Target_start_unconfirmed of string
  | Fence_recovery_required of { fence : Yojson.Safe.t; message : string; outcome : Yojson.Safe.t option }
  | Account_context_changed

let http ?(cls = Plain) ?text status = Http { status; text; cls }
let bad_request t = http ~text:t Bad_request
let forbidden t = http ~text:t Forbidden
let conflict t = http ~text:t Conflict
let unavailable t = http ~text:t Service_unavailable

let is_http = function
  | Http _ -> true
  | Cancelled | Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _ | Switch_undone _ | Recovery_failed _
  | Target_start_unconfirmed _ | Fence_recovery_required _ | Account_context_changed ->
      false

let is_service_unavailable = function
  | Http { status = Service_unavailable; _ } -> true
  | Http { status = Bad_request | Forbidden | Not_found | Conflict | Payload_too_large | Internal_server_error; _ }
  | Cancelled | Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _ | Switch_undone _ | Recovery_failed _
  | Target_start_unconfirmed _ | Fence_recovery_required _ | Account_context_changed ->
      false

let http_text = function
  | Http h -> Some (text_of h)
  | Cancelled | Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _ | Switch_undone _ | Recovery_failed _
  | Target_start_unconfirmed _ | Fence_recovery_required _ | Account_context_changed ->
      None

let carry_clean_refusals =
  [
    "conversation_unknown"; "conversation_not_found"; "conversation_ambiguous"; "conversation_diverged";
    "conversation_too_large"; "unsafe_entry"; "account_same"; "account_folder_refused"; "account_unknown";
    "account_no_agent"; "accounts_refused"; "target_no_space"; "carry_in_progress"; "carry_failed";
    "agent_unsupported"; "profile-context-changed"; "opencode-profile-busy"; "opencode-transfer-preflight";
  ]

let carry_copy_uncertain = function
  | None -> true
  | Some c -> not (List.mem c carry_clean_refusals)

let or_failed = function Some c when c <> "" -> c | Some _ | None -> "carry_failed"

let switch_undone ?(target_copy_remains = false) ~name ~code ~reason () =
  let uncertain = (not target_copy_remains) && carry_copy_uncertain code in
  Switch_undone
    {
      name;
      code = or_failed code;
      reason;
      target_copy_uncertain = uncertain;
      target_copy_remains = target_copy_remains || uncertain;
    }

let recovery_failed ?(target_copy_remains = false) ~name ~failure_code ~message () =
  let uncertain = (not target_copy_remains) && carry_copy_uncertain failure_code in
  Recovery_failed
    {
      name;
      code = or_failed failure_code;
      message;
      target_copy_uncertain = uncertain;
      target_copy_remains = target_copy_remains || uncertain;
    }

let message = function
  | Http h -> text_of h
  | Cancelled -> ""
  | Crash m -> m
  | Os_error m -> m
  | Whole_session_only r -> r
  | Accounts_unavailable { message; _ } -> message
  | Switch_undone { reason; _ } -> reason
  | Recovery_failed { message; _ } -> message
  | Target_start_unconfirmed _ -> "The target start failed or could not be confirmed"
  | Fence_recovery_required { message; _ } -> message
  | Account_context_changed -> ""

let class_name = function
  | Plain -> "http"
  | Host_not_reached -> "host_not_reached"
  | Host_bad_reply -> "host_bad_reply"
  | Creation_uncertain -> "creation_uncertain"
  | Gemini_settings_refused -> "gemini_settings_refused"
  | Released_stale_interrupt | Json_refusal -> "http"

let to_json : t -> Yojson.Safe.t = function
  | Http h ->
      `Assoc [ ("error", `String (class_name h.cls)); ("status", `Int (code h.status)); ("text", `String (text_of h)) ]
  | Cancelled -> `Assoc [ ("error", `String "cancelled") ]
  | Crash _ | Os_error _ -> `Assoc [ ("error", `String "crash") ]
  | Whole_session_only r -> `Assoc [ ("error", `String "whole_session_only"); ("reason", `String r) ]
  | Accounts_unavailable { message; code } ->
      `Assoc
        [
          ("error", `String "accounts_unavailable"); ("message", `String message);
          ("code", match code with Some c -> `String c | None -> `Null);
        ]
  | Switch_undone { name; code; reason; target_copy_remains; target_copy_uncertain } ->
      `Assoc
        [
          ("error", `String "switch_undone"); ("name", `String name); ("code", `String code);
          ("message", `String reason); ("target_copy_remains", `Bool target_copy_remains);
          ("target_copy_uncertain", `Bool target_copy_uncertain);
        ]
  | Recovery_failed { name; code; message; target_copy_remains; target_copy_uncertain } ->
      `Assoc
        [
          ("error", `String "recovery_failed"); ("name", `String name); ("code", `String code);
          ("message", `String message); ("target_copy_remains", `Bool target_copy_remains);
          ("target_copy_uncertain", `Bool target_copy_uncertain);
        ]
  | Target_start_unconfirmed name -> `Assoc [ ("error", `String "target_start_unconfirmed"); ("name", `String name) ]
  | Fence_recovery_required { fence; message; outcome } ->
      `Assoc
        [
          ("error", `String "fence_recovery_required"); ("fence", fence); ("message", `String message);
          ("outcome", match outcome with Some o -> o | None -> `Null);
        ]
  | Account_context_changed -> `Assoc [ ("error", `String "account_context_changed") ]

type 'a r = ('a, t) result

let ( let* ) = Result.bind

let guard f = try f () with G7b_py.Crash m -> Error (Crash m)
