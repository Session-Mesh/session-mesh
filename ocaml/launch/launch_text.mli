(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Python [str] operations the launch code relies on, on UTF-8 words. A byte
    that is not UTF-8 is kept as it is and counts as one code point, as
    Python's [surrogateescape] text reads it; whitespace is Python's
    [str.isspace] ({!Mesh_python_text.is_unicode_space}). *)

val strip : string -> string
(** [str.strip()]. *)

val lstrip : string -> string
(** [str.lstrip()]. *)

val code_points : string -> int
(** [len(s)]. *)

val has_two_words : string -> bool
(** [len(s.split()) > 1]. *)

val partition : string -> char -> string * bool * string
(** [s.partition(c)], the separator as a boolean. *)

val before_equals : string -> string
(** [s.split("=", 1)[0]]. *)

val basename : string -> string
(** [os.path.basename]. *)

val is_abs : string -> bool
(** [os.path.isabs]. *)

val path_parts : string -> string list
(** The components of a path as [pathlib] keeps them, without its root:
    empty and [.] components removed. *)

val drop_prefix : prefix:string -> string -> string option
