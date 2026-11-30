(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [organize.clean]: the text of a label, a folder name or a shown command. *)

val max_len : int
(** 60 code points. *)

val clean : string -> string
(** Tab, newline and carriage return become spaces; C0 and C1 controls,
    DEL and the bidi overrides and isolates (U+202A to U+202E, U+2066 to
    U+2069) are removed; runs of Python whitespace collapse to one space,
    with none at either end; the result is cut at {!max_len} code points.
    Read as UTF-8 by code point (an invalid sequence is U+FFFD).
    {post the result contains none of the characters listed above (other
    bidi marks such as U+200F stay, as in Python) and at most 60 code
    points}. *)
