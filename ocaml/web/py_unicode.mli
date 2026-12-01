(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The Unicode character properties of Python 3.12 that the front's file routes
    reproduce: [server.py] runs on Python 3.12, whose [unicodedata] is Unicode
    15.0. [uucp] and [uunf] may be of a later Unicode version: a character
    assigned after 15.0 is read as Python 3.12 reads it, unassigned (category
    [Cn], no decomposition). A property that changed between 15.0 and the
    libraries' version for a character assigned by 15.0 is not clamped:
    [tests/web-front-files-differential.test.ts] compares every code point with
    Python 3.12, so such a change fails the test. *)

val python_unicode_version : int * int
(** [(15, 0)]. *)

val assigned : Uchar.t -> bool
(** Assigned in Unicode 15.0. *)

val is_word : Uchar.t -> bool
(** [re]'s [\w] on a [str] in Python 3.12: ['_'], or [str.isalnum()] (a letter,
    [Lu Ll Lt Lm Lo], or a character with a numeric type). *)

val nfkc_has_netloc_delimiter : Uchar.t -> bool
(** The NFKC form of the character holds one of [/?#@:] while the character is
    not one of them: the characters for which [urllib.parse._checknetloc]
    raises. Composition never yields an ASCII character, so the test of the
    whole string is the test of each character. *)

val code_points : string -> int array
(** The code points of a UTF-8 text; each maximal invalid subpart is U+FFFD, as
    Python's ["utf-8"] codec with [errors="replace"] decodes it. *)

val utf_8 : int array -> string
(** The UTF-8 text of code points (each a Unicode scalar value). *)
