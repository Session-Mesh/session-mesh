(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type account = { host : string; alias : string option }
type selection = Inherit | Explicit of account
type t

val make : path:string -> t
val defaults : t -> (string * account option) list option
val default : t -> host:string -> account option option
val set_default : t -> host:string -> account:account option -> (unit, [ `Invalid | `Unavailable ]) result
val policy : t -> account:account -> bool option
val set_policy : t -> account:account -> automatic:bool -> (unit, [ `Invalid | `Unavailable ]) result
val project : t -> project_id:string -> host:string -> selection option
val set_project : t -> project_id:string -> host:string -> selection -> (unit, [ `Invalid | `Unavailable ]) result
