(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The failures of the lifecycle code, as the Python exception classes that
    server.py raises and catches. Each [except] clause of the Python catches a
    precise subset of this tree (a [HostNotReached] but not another 503, a
    [CreationUncertain] but not a 409...), so the classes are kept apart here
    and every handler matches them exhaustively. *)

type status =
  | Bad_request  (** 400 *)
  | Forbidden  (** 403 *)
  | Not_found  (** 404 *)
  | Conflict  (** 409 *)
  | Payload_too_large  (** 413: [HTTPRequestEntityTooLarge], a body over [client_max_size]. *)
  | Internal_server_error  (** 500 *)
  | Service_unavailable  (** 503 *)

val code : status -> int
val reason : status -> string

(** The subclass of [web.HTTPException] raised: the clauses that test it. *)
type http_class =
  | Plain
  | Host_not_reached  (** [HostNotReached] (a 503): nothing was sent. *)
  | Host_bad_reply  (** [HostBadReply] (a 503): sent, the reply unreadable. *)
  | Creation_uncertain  (** [CreationUncertain] (a 503): a [new] sent. *)
  | Gemini_settings_refused  (** [GeminiSettingsRefused] (a 503). *)
  | Released_stale_interrupt  (** Same foreground became idle before stop and the fence was released. *)
  | Json_refusal
      (** [_switch_refusal]: a plain [HTTPBadRequest] whose text is a JSON
          body, sent as [application/json]. *)

type http = { status : status; text : string option; cls : http_class }

val text_of : http -> string
(** aiohttp's body: the text, or ["<code>: <reason>"]. *)

type t =
  | Http of http
  | Cancelled  (** [asyncio.CancelledError]: never caught by [except Exception]. *)
  | Crash of string
      (** Any other [Exception] ([ValueError], [KeyError], an [OSError] that
          escapes...). *)
  | Os_error of string  (** An [OSError] (a file, a lock): some clauses catch it alone. *)
  | Whole_session_only of string  (** [WholeSessionOnly]: nothing was signalled. *)
  | Accounts_unavailable of { message : string; code : string option }
  | Switch_undone of {
      name : string;
      code : string;
      reason : string;
      target_copy_remains : bool;
      target_copy_uncertain : bool;
    }  (** [AccountSwitchUndone]. *)
  | Recovery_failed of {
      name : string;
      code : string;
      message : string;
      target_copy_remains : bool;
      target_copy_uncertain : bool;
    }  (** [AccountSwitchRecoveryFailed]. *)
  | Target_start_unconfirmed of string  (** [AccountSwitchTargetStartUnconfirmed]. *)
  | Fence_recovery_required of {
      fence : Yojson.Safe.t;
      message : string;
      outcome : Yojson.Safe.t option;
    }  (** [NativeFenceRecoveryRequired] with its [switch_outcome]. *)
  | Account_context_changed  (** [AccountContextChanged]. *)

val http : ?cls:http_class -> ?text:string -> status -> t
val bad_request : string -> t
val forbidden : string -> t
val conflict : string -> t
val unavailable : string -> t

val is_http : t -> bool
val is_service_unavailable : t -> bool
(** [except web.HTTPServiceUnavailable]: every 503 class. *)

val http_text : t -> string option
(** The text of an HTTP failure ([e.text]); [None] for the others. *)

val carry_clean_refusals : string list
val carry_copy_uncertain : string option -> bool
(** [_carry_copy_uncertain]. *)

val switch_undone :
  ?target_copy_remains:bool -> name:string -> code:string option -> reason:string -> unit -> t
(** [AccountSwitchUndone(name, code, reason, target_copy_remains=...)]. *)

val recovery_failed :
  ?target_copy_remains:bool -> name:string -> failure_code:string option -> message:string -> unit -> t

val message : t -> string
(** [str(exc)]. *)

val to_json : t -> Yojson.Safe.t
(** The normal form the differential vectors compare. *)

type 'a r = ('a, t) result

val ( let* ) : 'a r -> ('a -> 'b r) -> 'b r
val guard : (unit -> 'a r) -> 'a r
(** Runs a step whose Python reads may fail ([G7b_py.Crash]) as [Crash]. *)
