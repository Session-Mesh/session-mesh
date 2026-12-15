(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Account-bound conversation checks. The context is client-private: selecting
    a Pi history directory cannot accidentally create an OpenCode context. *)
type error = Missing_root of string | Invalid_profile

module type S = sig
  type context
  val configuration_layout : (string * string) option
  (** Environment variable and default directory for an unbound account. *)
  val context : home:string -> environ:(string * string) list -> Yojson.Safe.t ->
    (context, error) result
  val exists : context -> sid:string -> bool
  val found_in_root : root:string option -> sid:string -> bool
end

module Claude : S
module Codex : S
module Pi : S
module Opencode : S
module Unsupported : S
