(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type account = { host : string; alias : string option }
type selection = Inherit | Explicit of account
type t

val make : path:string -> t
val defaults : t -> (string * account option) list option
val default : t -> host:string -> account option option
val routing : t -> host:string -> (account option * (string * account) list) option
(** Snapshot of the default and explicit project overrides for one host. *)
val set_default : t -> host:string -> account:account option -> (unit, [ `Invalid | `Unavailable ]) result
val policy : t -> account:account -> bool option option
(** [None] when the settings cannot be read, [Some None] when no policy is set. *)
val references : t -> account:account -> bool option
(** Whether a persisted selection or policy still refers to this identity. *)
val set_policy : t -> account:account -> automatic:bool -> (unit, [ `Invalid | `Unavailable ]) result
val project : t -> project_id:string -> host:string -> selection option
val set_project : t -> project_id:string -> host:string -> selection -> (unit, [ `Invalid | `Unavailable ]) result
