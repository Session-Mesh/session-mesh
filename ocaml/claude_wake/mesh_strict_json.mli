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

(** What the text is read for. *)
type profile =
  | Settings_file
      (** As [json.loads] reads a Claude settings file: the last of repeated
          keys wins, and a lone surrogate escape is read as U+FFFD. The policy
          only reads ASCII keys and values, which no surrogate can make or
          merge. *)
  | Request_frame
      (** A request of the [mesh-claude-wake] program: a key repeated at any
          depth is invalid, and so is a lone surrogate escape
          ({!Lone_surrogate}). Python's [json.dumps] writes one for each byte of
          a path that is not UTF-8 (surrogateescape); U+FFFD would name another
          path, so such a request is not decoded. *)

type error =
  | Invalid of string  (** not RFC 8259 JSON, or over a limit *)
  | Lone_surrogate
      (** {!Request_frame} only: valid JSON, without repeated keys, holding a
          lone surrogate escape *)

val error_message : error -> string

val max_depth : int
(** Nesting limit, the one {!Mesh_jsonl_value.default_limits} applies. *)

val max_integer_digits : int
(** 4300: Python's default limit for [int()] of a decimal text, which
    [json.loads] applies to an integer literal (the sign does not count). A
    longer integer literal is invalid in both profiles; a number with a
    fraction or an exponent is a float, without that limit. Python's limit can
    be changed ([PYTHONINTMAXSTRDIGITS]); parity holds at the default. *)

val check : profile -> string -> (unit, error) result
(** The grammar of RFC 8259 section 2 to 7: white space is space, tab, line feed
    and carriage return; a number has no leading zero, no [+], no lone [.]; a
    string holds no byte below 0x20 and only the escapes of a quote, a
    backslash, a slash, [b f n r t] and [uXXXX]; no comment, trailing comma,
    single quote, identifier, [NaN] or [Infinity]; no integer literal over
    {!max_integer_digits} digits. In {!Request_frame}, two keys are the same
    when their UTF-16 code units are. *)

val decode :
  profile -> max_bytes:int -> string -> (Yojson.Safe.t, error) result
(** {!check}, then {!Mesh_jsonl_value.decode} (valid UTF-8 required; in
    {!Settings_file}, lone surrogates replaced and the last of repeated keys
    kept). *)
