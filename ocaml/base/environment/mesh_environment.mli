(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Environment keys never cache process state. Callers keep startup values. *)
type 'a key
val read : ?getenv:(string -> string option) -> 'a key -> 'a
val queue_max : int
val queue_limit : int key
val queue_timeout : float key
val queue_wake : bool key
val observation_runtime :
  ?getenv:(string -> string option) -> unit -> (string * string) option
val history_helper : string option key
type lifeline = Absent | Invalid | Pipe of int * int * int
val conversation_lifeline : lifeline key
val history_command : string option key
val history_disabled : bool key

(** Fresh process environment for child process inheritance. *)
val snapshot : unit -> string array

val documentation : unit -> string
