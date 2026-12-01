(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The text of the JSON arguments and of the answer.

    The listing's JSON is decoded {e once}, here, with the shared decoder
    ({!Mesh_jsonl_value.decode}: bounded length and depth, strict RFC 8259,
    comments and non-string keys refused, a repeated key keeps its last value
    at the place of its first, as Python's [json.loads] does), and written
    with [json.dumps] defaults, so that the bytes equal Python's. *)

val limits : Mesh_jsonl_value.limits
(** 64 MiB, 128 levels, invalid UTF-8 refused. *)

val decode : string -> (Yojson.Safe.t, Mesh_jsonl_value.error) result

val dumps : Yojson.Safe.t -> string
(** [json.dumps(value)] with its default separators, [ensure_ascii] and the [repr] of floats. *)
