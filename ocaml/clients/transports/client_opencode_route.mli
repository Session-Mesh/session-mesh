(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type route = { session : string; activity : [ `Idle | `Running | `Pending ] option }

val process_environment : int -> string list -> ((string * string) list * Account_context.binding) option
val read_opencode_route : address:string -> pid:int -> process_start:string -> route option
(** Owned private socket, exact peer PID/UID, bounded reply and post-read process incarnation. *)
