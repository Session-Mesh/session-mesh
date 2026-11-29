(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Python's [shlex] as the launch code uses it: [split] (POSIX mode, no
    comments), [quote] and [join]. Only ASCII characters are special, so the
    functions work on bytes and keep any other byte as it is. *)

type error =
  | No_closing_quotation  (** [ValueError("No closing quotation")]. *)
  | No_escaped_character  (** [ValueError("No escaped character")]. *)

val split : string -> (string list, error) result
(** [shlex.split(text)]: whitespace is space, [\t], [\r] and [\n]. *)

val quote : string -> string
(** [shlex.quote]: [''] for the empty word, the word itself when it holds
    only [A-Za-z0-9_@%+=:,./-], else single quotes. *)

val join : string list -> string
(** [shlex.join]. *)
