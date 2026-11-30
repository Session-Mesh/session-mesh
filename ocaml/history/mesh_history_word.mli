(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

val is_word : int -> bool
(** Whether the code point matches [\w] in Python's [re] on a [str] (Unicode
    16.0): alphanumeric, or ["_"]. *)
