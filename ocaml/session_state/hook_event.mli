(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The v0 hook event envelope of [POST /api/event]: what [_event_body],
    [_event_detail] and [_event_record] of [server.py] accept.

    Invariants of {!t}: the type is one of the five kinds; [at] is finite,
    within 24 h before and 60 s after the receipt, and never later than the
    receipt; [id] matches [[A-Za-z0-9_.:-]{1,64}]; [detail] is an object of at
    most 8 members, keys [[a-z][a-z0-9_]{0,31}], values strings of at most 256
    characters, booleans, nulls or finite numbers, at most 2048 bytes once
    written compactly. The only way to build one is {!of_body}. *)

type kind = Working | Waiting_permission | Waiting_question | Done | Error

val kind_to_string : kind -> string
val kind_of_string : string -> kind option

type t = private {
  kind : kind;
  at : float;
  received : float;  (** wall clock at receipt *)
  received_steady : float;  (** monotonic clock at receipt; meaningful to this process only *)
  id : string option;
  detail : (string * Yojson.Safe.t) list option;
}

type error =
  | Too_large  (** the body is over 8192 bytes: 413 *)
  | Not_an_object  (** not UTF-8, not JSON, NaN or Infinity, or not an object: 400 ["JSON object expected"] *)
  | Unknown_field
  | Invalid_version
  | Invalid_type
  | Invalid_date
  | Invalid_id
  | Invalid_detail
  | Detail_too_large  (** 413 *)

val status : error -> int
val message : error -> string
(** The text of the aiohttp error ([""] for the two 413). *)

val decode_body : string -> (Yojson.Safe.t, error) result
(** [_event_body] on the bytes of the request: the size bound, UTF-8, JSON
    without [NaN]/[Infinity]/[-Infinity], and an object. *)

val of_body : now:float -> steady:float -> Yojson.Safe.t -> (t, error) result
(** [_event_record]; [now] and [steady] are the wall and monotonic clocks at
    receipt. *)

val detail_json : t -> Yojson.Safe.t
(** [event["detail"] or {}] as a JSON object. *)

val hook_json : t -> Yojson.Safe.t
(** The event as a listing shows it ([entry["hook"]]): every field but
    [received_steady]. *)
