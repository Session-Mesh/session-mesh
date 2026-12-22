(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type account = { host : string; alias : string option }
type selection = Inherit | Explicit of account
type t

val make : path:string -> t
val make_with_sync_dir : path:string -> sync_dir:(Unix.file_descr -> unit) -> t
val defaults : t -> (string * account option) list option
val default : t -> host:string -> account option option
val routing : t -> host:string -> (account option * (string * account) list) option
(** Snapshot of the default and explicit project overrides for one host. *)
val set_default : t -> host:string -> account:account option -> (unit, [ `Invalid | `Unavailable | `Durability_unknown ]) result
val with_policy : t -> account:account -> (bool option option -> 'a) -> 'a
(** Keep policy edits serialized with the local grant transaction. The callback
    must not re-enter this store or perform any forge request. *)
val policy : t -> account:account -> bool option option
(** [None] when the settings cannot be read, [Some None] when no policy is set. *)
val any_automatic : t -> bool
(** Whether any explicitly configured account policy enables automatic following.
    An unreadable policy store cannot authorize a request. *)
val references : t -> account:account -> bool option
(** Whether a persisted selection or policy still refers to this identity. *)
val set_policy : ?on_saved:(bool -> unit) -> t -> account:account -> automatic:bool -> (unit, [ `Invalid | `Unavailable | `Durability_unknown ]) result
(** [on_saved] receives whether any explicit policy is automatic, after publication
    (including when directory sync fails and durability is unknown),
    while writes remain serialized. It must not re-enter this settings store. *)
val project : t -> project_id:string -> host:string -> selection option
val set_project : t -> project_id:string -> host:string -> selection -> (unit, [ `Invalid | `Unavailable | `Durability_unknown ]) result
