(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Python's [json.dumps] for the values the view answers with, byte for
    byte: [", "] and [": "] separators, keys in insertion order.

    Strings are byte strings read as Python's [os.fsdecode] reads a file
    name: UTF-8, each invalid byte standing for the lone surrogate
    [U+DC80 + byte] ([surrogateescape]), which [json.dumps] writes as
    [\udcXX]. *)

type t =
  | Null
  | Bool of bool
  | Int of int
  | Float of float
  | String of string
  | List of t list
  | Object of (string * t) list

val dumps : t -> string
(** [json.dumps(value)] ([ensure_ascii=True]). [Float]: the shortest text
    that reads back as the same number, with [".0"] when integral, as
    Python's [repr] gives for the magnitudes the view stores (Unix times). *)

val string_literal : ensure_ascii:bool -> string -> string
(** [json.dumps(text, ensure_ascii=...)] of one string. Without
    [ensure_ascii], non-ASCII text is kept as it is (U+007F included) and only
    the quote, the backslash and the controls below U+0020 are escaped. *)
