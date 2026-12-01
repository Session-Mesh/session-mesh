(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The few Python [str] operations that [observability.py] applies to a
    procfs file: a text-mode read, [split()] and [int()]. Text is an array of
    code points. *)

val decode_file : string -> Uchar.t array option
(** [open(path, encoding="utf-8").read()] on the bytes of a file: [None] when
    they are not UTF-8 ([UnicodeDecodeError]); ["\r\n"] and ["\r"] become
    ["\n"] (universal newlines). *)

val split : Uchar.t array -> Uchar.t array list
(** [str.split()]: runs of Unicode white space separate the words (the 29
    characters of Python 3.12's [str.isspace]). *)

val int_of : Uchar.t array -> int option
(** [int(word)] for a word without white space: an optional sign, decimal
    digits of any script (category Nd of Unicode 15), single underscores
    between digits, at most 4300 digits. [None] where Python raises
    [ValueError], and for a magnitude of 2{^61} or more (Python's integers
    have no bound). *)
