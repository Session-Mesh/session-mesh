(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [json.dumps] of Python (default separators [", "] and [": "]).

    - [ensure_ascii] (default true, as Python): code points above U+007F are
      written as [\uXXXX], a pair for those above U+FFFF; false keeps UTF-8.
      Control characters are always escaped; U+007F is escaped only with
      [ensure_ascii].
    - [sort_keys] (default false) orders object keys by code point, as Python
      orders [str] (here: by UTF-8 bytes, the same order).
    - [compact] (default false) is [separators=(",", ":")].
    - [indent] is [indent=n]: each item on its own line, indented [n] spaces
      per level, items separated by [","]; an empty list or object stays
      [[]] or [{}].
    - Floats are written as [repr(float)] does ([1e+16], [1e-05], [1.0],
      [NaN], [Infinity]). *)

val dumps : ?ensure_ascii:bool -> ?sort_keys:bool -> ?compact:bool -> ?indent:int -> Yojson.Safe.t -> string

val float_repr : float -> string
(** [repr(float)]. *)
