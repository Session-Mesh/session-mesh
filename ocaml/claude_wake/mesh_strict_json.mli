(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** JSON text as RFC 8259 defines it, and nothing more.

    {!Mesh_jsonl_value.decode} lets Yojson's lexer through, which also takes an
    identifier as an object key ([{a: 1}]) and the literals [NaN], [Infinity]
    and [-Infinity]. Python's [json.loads] refuses an identifier key, so a
    settings file written that way is unreadable for the Python policy, and
    reading it would let Mesh decide on values Claude may ignore. This module
    checks the grammar first, then hands the text to {!Mesh_jsonl_value.decode}
    for the value. The three literals, which [json.loads] takes, are refused
    too: they are not RFC 8259 JSON, and an unreadable settings file is the
    fail-closed side. *)

type duplicates =
  | Keep_last  (** [json.loads]: the last of the repeated keys wins *)
  | Refuse  (** a repeated key, at any depth, makes the text invalid *)

val max_depth : int
(** Nesting limit, the one {!Mesh_jsonl_value.default_limits} applies. *)

val check : duplicates:duplicates -> string -> (unit, string) result
(** The grammar of RFC 8259 section 2 to 7: white space is space, tab, line feed
    and carriage return; a number has no leading zero, no [+], no lone [.]; a
    string holds no byte below 0x20 and only the escapes of a quote, a
    backslash, a slash, [b f n r t] and [uXXXX]; no comment, trailing comma,
    single quote, identifier, [NaN] or [Infinity]. Two keys are the same when
    their UTF-16 code units are once decoded as {!Mesh_jsonl_value.decode} reads
    them (a lone surrogate is U+FFFD). *)

val decode :
  duplicates:duplicates ->
  max_bytes:int ->
  string ->
  (Yojson.Safe.t, string) result
(** {!check}, then {!Mesh_jsonl_value.decode} (valid UTF-8 required, lone
    surrogates replaced, the last of repeated keys kept). *)
