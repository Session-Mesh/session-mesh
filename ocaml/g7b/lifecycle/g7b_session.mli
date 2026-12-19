(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Starting and stopping sessions (server.py [new_session], [_send_launch],
    [unique_name], [api_kill], [api_organize]): the checks, the preparation of
    the launch line and the [new] request in the Python's order. A launch that
    names its conversation is sent only once the identity registry recorded
    that conversation for it ([Claimed]); a refusal that is final drops the
    record again, an unknown outcome (a [CreationUncertain], a cancellation)
    keeps it, since the session may still appear. *)

type json = Yojson.Safe.t

(** The registry's record of a launch's conversation, made only by an
    [active] claim: what a [new] request naming a conversation requires. *)
module Claimed : sig
  type t
end

(** The state [respawn.claim_identity] answers. *)
type claim_state = Active | Held | Other

module type ENV = sig
  include G7b_host.HOST

  type context

  val context_env : context -> json
  val context_revision : context -> string
  val context_id : context -> string
  val context_executable : context -> string
  val same_context : context -> context -> bool

  val allows_cwd : string -> bool
  val is_home_directory : string -> bool
  val client_policy : known_agent:string -> G7b_launch.client_policy
  val managed_launch_supported : known_agent:string -> bool
  val conversation_id_valid : known_agent:string -> string -> bool
  val validate_default_restore : known_agent:string option -> revision:string -> unit G7b_error.r
  val managed_launch_context : json -> context G7b_error.r
  val profile_launch_context :
    account:string option -> known_agent:string option -> revision:string option -> context option G7b_error.r
  val switch_profile_context : id:string -> known_agent:string option -> revision:string -> context G7b_error.r
  val default_launch_context : string option -> context option
  val account_environment : string option -> string option -> json G7b_error.r
  val prepare_launch : known_agent:string option -> command:string -> cwd:string ->
    context option -> fresh:bool -> G7b_launch.prepared G7b_error.r

  val new_nonce : unit -> string
  val activate_launch : known_agent:string option -> command:string -> nonce:string ->
    cwd:string -> account_env:json -> string G7b_error.r
  val profile_command : string -> context -> string option -> string
  val with_account : string -> json -> string
  val issue_token : string -> string -> string
  val mesh_reach_env : unit -> (string * json) list

  val claim_identity : session:json -> agent:string -> sid:string -> evidence:string -> live:json list ->
    claim_state G7b_error.r
  (** [respawn.claim_identity(..., "chosen", ..., required=True)]; an
      [Os_error] means the record may not be durable. *)

  val forget_identity : json -> unit G7b_error.r
  (** [respawn.forget_identity]; an [Os_error] is logged. *)

  val log : string -> unit
end

type extra = {
  managed_profile : json option;
}
(** The managed Codex profile supplied by the approved launch route. Client
    preparation is retained only through the opaque preparation API. *)

val no_extra : extra

module Make (E : ENV) : sig
  type preparation
  val prepare_session : G7b_launch.start -> preparation G7b_error.r
  (** Prepare against the same account selection as creation, before stopping
      an external process. A preparation is bound to the exact start/context
      and standby phase, and consumed at the first creation attempt.
      Created client resources retain their existing lifecycle cleanup policy;
      this ticket does not add rollback of Pi overlays or hook directories. *)
  val unique_name : string -> int -> string G7b_error.r
  val new_session : ?extra:extra -> ?prepared:preparation -> G7b_launch.start -> string G7b_error.r
  val new_session_with_identity :
    ?extra:extra -> include_created:bool -> G7b_launch.start -> (string * json option) G7b_error.r
end

(** The effects of [api_kill] and [api_organize] beyond the host. *)
module type KILL_ENV = sig
  val observe_names : json list -> unit G7b_error.r
  (** [_describe_with_hooks] then [_observe_names(..., project=False)]. *)

  val close_conversation : string -> json -> unit G7b_error.r
  (** [fsutil.conversation_optional("close", ...)]. *)

  val forget_killed : string -> json -> unit G7b_error.r
  (** [respawn.forget_live], [board.remove], the board signals and opens.
      Run after the close whatever its outcome (the [finally] of [api_kill]);
      a board store failure is logged and not returned ([_forget_board]). *)

  val organize_apply : json -> json -> json G7b_error.r
  (** [organize.apply]; a [ValueError] is [Error (Http 400)] with its text. *)

  val organize_clean : json -> json
  val rename_folder : json -> json -> unit G7b_error.r
  val with_organisation_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
  (** [respawn.rename_folder]; an [Os_error] rolls the organisation back. *)
end

module Make_routes (H : G7b_host.HOST) (K : KILL_ENV) : sig
  val kill : name:string -> body:string -> G7b_body.reply G7b_error.r
  (** [api_kill]: the incarnation [created] of [body] stopped by [kill_if],
      never by name alone. *)

  val organize : body:string -> G7b_body.reply G7b_error.r
  (** [api_organize]; it takes the organisation lock itself
      ([K.with_organisation_lock]), so the caller must not hold it. *)
end
