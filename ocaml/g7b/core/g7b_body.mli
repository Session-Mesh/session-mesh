(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Request bodies and replies of the lifecycle routes, as aiohttp states
    them. Bodies are decoded once, by the shared bounded decoder
    ([Mesh_jsonl_value], 1 MiB: [BODY_MAX]), which keeps Python's
    last-duplicate-key rule. *)

type reply = { status : int; body : Yojson.Safe.t; no_store : bool }
(** [web.json_response]: the status, the JSON body, [Cache-Control: no-store]. *)

val json : ?status:int -> ?no_store:bool -> Yojson.Safe.t -> reply

val body_max : int
(** [BODY_MAX], the application's [client_max_size]: 1 MiB. *)

val read : string -> string G7b_error.r
(** [request.read()]: a body longer than {!body_max} is aiohttp's 413
    ([HTTPRequestEntityTooLarge]), before any decoding, as every route that
    reads its body through aiohttp answers, with aiohttp 3.14's text. *)

val decode : string -> (Yojson.Safe.t, Mesh_jsonl_value.error) result
(** [json.loads] of a body that {!read} accepted. *)

val json_object : string -> Yojson.Safe.t G7b_error.r
(** [json_object]: {!read}, then a JSON object, else 400 ["JSON object
    expected"]. *)

val reply_json : reply G7b_error.r -> Yojson.Safe.t
(** What the differential vectors compare: the status and the JSON body, or
    the status and the text of an error (500 and aiohttp's text for an
    unhandled exception), with [json] for a refusal sent as [application/json]. *)

val valid_name : string -> bool
(** [NAME_RE]: [[A-Za-z0-9_-]{1,48}]. *)
