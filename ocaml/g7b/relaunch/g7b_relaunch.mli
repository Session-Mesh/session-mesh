(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Restarting a session's agent without ever running its conversation twice
    (server.py [replace_session] and what it calls): the agent stopped and
    started again in the same terminal ([stop_agent_if] then [start_if]), or
    a dormant standby session prepared, the source retired ([kill_if]) and
    gone, then the agent started in the standby; for a native account switch,
    the session's input fenced ([switch_input_acquire]) with its evidence
    saved durably first, and released once the outcome is known.

    Every check and the order of the host effects are the Python's; the
    differential vectors compare the ordered list of host requests and
    effects. The orderings that keep one conversation in one process are also
    types: a start needs the proof its stop produced, a standby start the proof
    that the source left the listing, a fence is forgotten only once released
    or never acquired. *)

type json = Yojson.Safe.t

(** {1 Proofs} *)

(** The incarnation [stop_agent_if] left: built only by [stop_agent] from an
    [ok] reply. *)
module Stopped : sig
  type t = private { created : json }
end

(** The source session retired by an acknowledged [kill_if]. *)
module Retired : sig
  type t = private { name : string; created : json }
end

(** The retired source no longer listed: built only by [wait_source_gone]. *)
module Source_gone : sig
  type t
end

(** The standby the PTY host confirmed (name, created and the nonce of this
    restart). *)
module Standby : sig
  type t = private { item : json; nonce : string }
end

type saved
type acquired

(** The native-switch fence: [saved] once its evidence is durable, [acquired]
    once the host acknowledged [switch_input_acquire]. *)
module Fence : sig
  type 'state t

  val to_json : _ t -> json
  (** [{name, created, creation_receipt, fence_id}] in this order. *)

  val fence_id : acquired t -> string
end

(** That a fence's evidence may be forgotten: its release was acknowledged,
    or its acquisition refused or never sent. *)
module Forgettable : sig
  type t
end

(** Whether the fenced stop started, and whether the host refused it before
    any signal ([fence_state]); written only by [stop_agent]. *)
module Stop_state : sig
  type t

  val stop_started : t -> bool
  val stop_refused : t -> bool
end

(** {1 Effects} *)

type switch_outcome = {
  phase : string;  (** [switch_phase] *)
  id : string option;
  target_copy_remains : bool;
  target_copy_uncertain : bool;
}

val outcome_json : switch_outcome -> json

module type ENV = sig
  include G7b_host.HOST
  include G7b_host.CLOCK

  type context
  (** An account profile context (accounts.py's resolution, G5). *)

  val context_env : context -> json
  val context_revision : context -> string
  val context_id : context -> string

  val is_home_directory : string -> bool
  val native_profile_mode : unit -> bool
  val new_nonce : unit -> string
  val new_fence_id : unit -> string

  val restart_profile_context :
    source:json -> account:string option -> known_agent:string -> switch:bool -> context option G7b_error.r
  (** [_restart_profile_context]. *)

  val profile_launch_context : account:string option -> known_agent:string -> revision:string -> unit G7b_error.r
  (** [_profile_launch_context] as a revalidation (its result unused). *)

  val account_environment : string option -> string -> json G7b_error.r
  val switch_root_identity : context -> json G7b_error.r
  val switch_profile_context : id:string -> known_agent:string -> revision:string -> unit G7b_error.r

  val default_context_revision : known_agent:string -> json -> (string, [ `Unbound ]) result
  (** [accountswitch.default_context(agent, env)["context_revision"]]. *)

  val prepared_launch :
    known_agent:string ->
    command:string ->
    cwd:string ->
    context option ->
    (string * string option * G7b_launch.vibe option) G7b_error.r
  (** [_prepared_launch]: everything that can fail, done before a stop. *)

  val claude_launch_command : command:string -> nonce:json -> cwd:string -> account_env:json -> string G7b_error.r
  val claude_clear_socket : nonce:json -> unit G7b_error.r
  val profile_command : string -> context -> string -> string
  val with_account : string -> json -> string

  val arrangement_of : string -> json -> json option G7b_error.r
  (** [_arrangement_of]: [Ok None] also when it cannot be read (logged); a
      cancellation propagates. *)

  val organize_carry : source:string * json -> target:string * json -> json option -> unit G7b_error.r
  (** [organize.carry]; a [Crash] ([OSError], [ValueError]) or an HTTP
      failure is logged and the restart goes on; any other failure
      propagates. *)

  val new_session : G7b_launch.start -> string G7b_error.r
  (** The lifecycle library's [new_session]. *)

  val save_fence : request_id:string -> json -> unit G7b_error.r
  (** [_save_native_fence]: created exclusively, the directory synced. *)

  val forget_fence : request_id:string -> unit
  (** [_forget_native_fence]: the checkpoint, then the fence. *)

  val log : string -> unit
end

(** {1 The restart} *)

type legacy_switch = { target : string option; carry : unit -> unit G7b_error.r }
(** [switch = (target, carry)] of a legacy account switch; [target]: [None]
    for the default account. *)

(** How the conversation is carried by a native account switch ([switch[1]]),
    run once the source stopped: claude, codex and pi copy it between the two
    profile folders; OpenCode's transfer takes the acquired fence and answers
    the transfer request and the native id of the conversation it created. *)
type native_carry =
  | Carry of (unit -> unit G7b_error.r)
  | Carry_fenced of (acquired Fence.t -> (json * json) G7b_error.r)

(** A native account switch (server.py's six-element [switch] tuple): the
    request id its fence evidence is keyed by and both bound profile contexts
    are fields, so a native switch without them cannot be built (the Python
    checks the tuple's length at run time). *)
type 'context native_switch = {
  target : string option;  (** The target account; [None] for the default one. *)
  carry : native_carry;
  source_context : 'context;
  target_context : 'context;
  request_id : string;
  operator : bool;  (** [initiator == "operator"]: the idle state is checked again before the stop. *)
}

(** The [switch] argument of [replace_session]: a legacy switch (one copy
    between account folders, no fence) or a native one. *)
type 'context switch = Legacy of legacy_switch | Native of 'context native_switch

module Make (E : ENV) : sig
  val stop_agent :
    ?phase:G7b_launch.Phase.t ->
    ?settings_binding:json ->
    ?fence:acquired Fence.t * Stop_state.t ->
    source:json ->
    known_agent:string ->
    unit ->
    Stopped.t G7b_error.r
  (** [_stop_agent]. *)

  val start_in_place :
    ?phase:G7b_launch.Phase.t ->
    ?context:E.context ->
    ?expected_identity:json ->
    ?validate_default_target:bool ->
    ?pin_cwd:bool ->
    ?fence:acquired Fence.t ->
    source:json ->
    Stopped.t ->
    cwd:string ->
    command:string ->
    agent:string option ->
    known_agent:string ->
    notice:string option ->
    vibe:G7b_launch.vibe option ->
    account:string option ->
    account_env:json ->
    unit ->
    unit G7b_error.r
  (** [_start_in_place] in the incarnation the stop left. *)

  val release_fence : acquired Fence.t -> Forgettable.t G7b_error.r
  (** [_release_native_fence]: [Fence_recovery_required] when not
      acknowledged. *)

  val forget_fence : request_id:string -> Forgettable.t -> unit

  val fenced :
    request_id:string ->
    source:json ->
    (acquired Fence.t -> Stop_state.t -> string G7b_error.r) ->
    string G7b_error.r
  (** [relaunch_in_place] for a native switch: the fence saved, acquired,
      the restart run, the fence released and forgotten, or the error says
      what to inspect ([switch_outcome]). *)

  val wait_source_gone : Retired.t -> standby:string -> Source_gone.t G7b_error.r
  val confirm_standby : json -> nonce:string -> Standby.t G7b_error.r

  val relaunch_in_place :
    ?phase:G7b_launch.Phase.t ->
    ?switch:legacy_switch ->
    ?settings_guard:(unit -> unit G7b_error.r) ->
    ?settings_binding:json ->
    source:json ->
    cwd:string ->
    command:string ->
    agent:string option ->
    known_agent:string ->
    account:string option ->
    unit ->
    string G7b_error.r
  (** [_relaunch_in_place] for a restart or a legacy switch. *)

  val replace_with_new_session :
    ?phase:G7b_launch.Phase.t ->
    ?switch:legacy_switch ->
    ?settings_guard:(unit -> unit G7b_error.r) ->
    old_name:string ->
    old_created:json ->
    base:string ->
    cwd:string ->
    command:string ->
    agent:string option ->
    known_agent:string ->
    account:string option ->
    source:json ->
    unit ->
    string G7b_error.r

  val replace_session :
    ?phase:G7b_launch.Phase.t ->
    ?switch:legacy_switch ->
    ?settings_guard:(unit -> unit G7b_error.r) ->
    ?settings_binding:json ->
    old_name:string ->
    old_created:json ->
    base:string ->
    cwd:string ->
    command:string ->
    agent:string option ->
    known_agent:string ->
    account:string option ->
    source:json ->
    unit ->
    string G7b_error.r
  (** [replace_session] (restart and legacy switch; a native switch goes
      through [fenced]). *)

  val foreground_process_identity : source:json -> json -> json G7b_error.r
  val settings_process_binding : source:json -> json -> json G7b_error.r
end

val relaunches_in_place : json -> bool
val relaunches_bound_in_place : json -> bool
val stop_refusal_text : string -> name:string -> string option
val not_started_again : string -> G7b_error.t
