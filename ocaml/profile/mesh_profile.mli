(******************************************************************************)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                  *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                           *)
(******************************************************************************)

type trace = int option

val trace : unit -> trace
val set_enabled : bool -> unit

(** SIGUSR1 enables new traces; SIGUSR2 disables them. *)
val install_signals : unit -> unit

val span : trace -> string -> (unit -> 'a) -> 'a
