(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


(** Python's text conversions that server.py applies to request values and
    that decide a reply's text or a check: [str()] of a decoded JSON value,
    [str.strip()], [PurePosixPath(p).name], [int(s)] of a key, and
    [json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=True)]. *)

type json = Yojson.Safe.t

val strip : string -> string
(** [str.strip()]: Unicode whitespace ([str.isspace]) removed at both ends. *)

val repr_string : string -> string
(** [repr(s)] of a string: a character that is not [str.isprintable] (the
    categories Cc, Cf, Cs, Co, Cn, Zl, Zp and Zs, the space excepted, in
    Python 3.12's Unicode 15.0) is escaped. *)

val is_printable : string -> bool
(** [s.isprintable()] of valid UTF-8 (the characters {!repr_string} does not
    escape); [false] for invalid UTF-8. *)

val str : json -> string
(** [str(v)]: a string as it is, any other value as Python's [repr]. *)

val path_name : string -> string
(** [PurePosixPath(p).name]: the last component, [""] for ["/"], ["."] and [""]. *)

val int_of_string : string -> json option
(** [int(s)] of a decimal string (Unicode whitespace, a sign, single
    underscores between digits, any Unicode decimal digit of Unicode 15.0);
    [None] where Python raises [ValueError]. *)

val dumps_sorted_ascii : json -> string
(** [json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=True)]. *)
