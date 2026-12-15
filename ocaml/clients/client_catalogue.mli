(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type t

val create : registry:Client_registry.t -> enabled:string list ->
  commands:(string * string list) list -> t
(** Keep configured command order and arguments. Every command must name a
    registered preset and have a nonempty executable. Disabled presets are not
    offered, but their declaration still validates requested options. *)

val default_commands : registry:Client_registry.t -> install:Launch_install.t ->
  ((string * string list) list, Client_intf.launch_error) result

val saved_options : Launch_settings.named_options -> string -> string list

val presets : t -> string list
val command : t -> string -> string option
val agent_type : t -> string -> string option
val resumable : t -> string list
val effective_launch : t -> string -> string list -> string list G7b_error.r
