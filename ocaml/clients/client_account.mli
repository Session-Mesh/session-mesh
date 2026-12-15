(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type json = Yojson.Safe.t

type runtime = {
  proc : (module Account_context.PROC);
  platform : string;
  process_env : (string * string) list;
  conf_dir : string;
  profile : account:string -> agent:string -> revision:string option -> json option G7b_error.r;
  bind_process : source:json -> json -> json G7b_error.r;
  query_process : request:json -> string list -> json option G7b_error.r;
  blocking_bool : label:string -> (unit -> bool) -> bool;
}

module type S = sig
  val profile_policy : G7b_launch.profile_policy option
  val restart_refusal : native:bool -> string option
  val managed_launch : bool
  val managed_reference : preset:string -> json -> bool
  val default_launch_context : environ:(string * string) list -> json option
  type target
  type source
  val target : runtime -> account:json -> revision:json -> configuration_only:bool -> target G7b_error.r
  val observe_source : runtime -> account:json -> revision:json -> configuration_only:bool ->
    observed:json -> source:json option -> source G7b_error.r
  val target_json : target -> json
  val source_json : source -> json
  val profiles_idle : runtime -> roots:string list -> bool
  (** Unsupported or uncertain writer observation refuses with [false]. *)
  val receipt_peer_matches : proc:(module Account_context.PROC) -> identity:json ->
    observed:json -> shell_pid:json -> context:json -> bool
end

(** Preserve the complete legacy launch envelope at the boundary. Source and
    target contexts remain distinct abstract types; roots and metadata are not
    reconstructed through a lossy serialization. *)
module Make (Name : sig val name : string end) : S

val root_identity : policy:G7b_launch.profile_policy option -> json -> json G7b_error.r
(** Pin every root required by the declared profile protocol. Default roots may
    be directory symlinks; named profile roots must be real directories. *)

val overlay_matches : overlay:string -> conf_dir:string -> profile:string -> bool
val confirm_darwin_context : configuration_only:bool ->
  confirm:(key:string -> expected:string -> unset:string list -> bool G7b_error.r) ->
  kind:string -> context:json -> environ:(string * string) list -> unit G7b_error.r
val observe_default : proc:(module Account_context.PROC) -> platform:string ->
  ?configuration_only:bool -> proc_root:string ->
  kind:string -> json option -> (Account_context.context * Account_context.binding) option G7b_error.r
