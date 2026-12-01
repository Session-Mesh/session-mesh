(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A process id: a positive integer ([_raw_entry]'s [pid > 0]). *)

type t = private int

val of_int : int -> t option
val of_json : Yojson.Safe.t -> t option
(** An [`Int] above zero; a float, a boolean or a string is [None]. *)

val to_int : t -> int
val equal : t -> t -> bool
