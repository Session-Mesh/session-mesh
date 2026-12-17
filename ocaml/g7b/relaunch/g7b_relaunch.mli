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

(** The incarnation an acknowledged [stop_agent_if] left, with the identity
    registry's holder of the stopped incarnation carried over to it
    ([ENV.hold_across_stop]) before anything else ran: built only by
    [stop_agent], and what every [start_if] requires, so that no start in
    place can be sent while the conversation is free for another launch.
    The carry is the deliberate divergence from server.py (see
    [Respawn_snapshot.Holder_carry] in ocaml/lifecycle): it is undone when
    the restart ends with the start known not to have happened (not sent,
    or refused by the host's reply); it stays after an acknowledged start
    and after a start whose reply was lost, since the agent may run. *)
module Held_across_stop : sig
  type t

  val created : t -> json
  val stopped : t -> Stopped.t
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

(** The native target may start: the carry succeeded and the target
    profile was revalidated after it, in the incarnation the bound stop left.
    Built only inside the native restart, which starts the target with it. *)
module Target_ready : sig
  type t = private { created : json; identity : json }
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
  val default_launch_context : string option -> context option G7b_error.r
  val switch_root_identity : context -> json G7b_error.r
  val switch_profile_context :
    id:string -> known_agent:string -> revision:string -> ?observed:json -> ?source:json -> unit -> json G7b_error.r
  (** [_switch_profile_context(id, known_agent, revision[, observed_agent, source])]: with the observed agent, the
      context bound to its process ([process_pid], [process_start]). *)

  val default_context_revision : known_agent:string -> json -> (string, [ `Unbound ]) result
  (** [accountswitch.default_context(agent, env)["context_revision"]]. *)

  val prepared_launch :
    known_agent:string ->
    command:string ->
    cwd:string ->
    context option ->
    (string * string option * G7b_launch.vibe option) G7b_error.r
  (** [_prepared_launch]: everything that can fail, done before a stop. *)

  val client_policy : known_agent:string -> G7b_launch.client_policy

  val activate_command : known_agent:string -> command:string -> nonce:json -> cwd:string -> account_env:json -> string G7b_error.r
  val clear_session : known_agent:string -> nonce:json -> unit G7b_error.r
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

  (** {2 The conversation holder across a stop} *)

  type hold
  (** What a carry changed, to undo it. *)

  val hold_across_stop : source:json -> created:json -> hold G7b_error.r
  (** Add to the identity registry a copy of the active entry of the
      incarnation [source] (name, created, nonce of its meta) bound to
      [created], the incarnation the stop left
      ([Respawn_snapshot.Holder_carry.carry], under the registry lock,
      written durably); the entry of [source] stays. No entry: nothing to
      do. A full registry ([Registry_full]: nothing evicted) or another
      failure is an [Error]: no start follows. Called only by [stop_agent],
      right after reading the acknowledged stop. A launch claim whose
      registry update runs between the host's stop and this write is not
      covered: the wiring decides whether to serialise the two (runtime
      only). *)

  val release_hold : hold -> unit
  (** [Respawn_snapshot.Holder_carry.release]: the registry as Python leaves
      it, once the start is known not to have happened. A failure is
      logged. *)

  val keep_hold : hold -> unit
  (** The restart ended with its start acknowledged or left uncertain: the
      carried entry stays in the registry, and the carry is settled
      ([Respawn_snapshot.Holder_carry.settled]). The wiring passes every
      carry to [Respawn_snapshot.record_change] ([~carried]) from the carry
      on, and after settlement while [Holder_carry.retained] holds after a
      registry write, so that a host list read before the carry and
      recorded more than [Mesh_identity.grace] after it prunes the carried
      entry neither before the start nor after it (runtime only: the wiring
      keeps the carries). *)

  (** {2 Native switch} *)

  val context_json : context -> json
  (** The context as the Python dict ([conversation], [process_pid],
      [process_start], [roots]...): read with Python's semantics, a missing
      key is a [KeyError]. *)

  val describe_with_hooks : json list -> json G7b_error.r
  (** [_describe_with_hooks(listed, False)]: [{"mesh": [...], ...}]. *)

  val proc_start : json -> json
  (** [discover.proc_start(pid)] (0 when it cannot be read). *)

  val process_environment : json -> (json * json, [ `Unbound | `Failed of G7b_error.t ]) result
  (** [accountswitch.process_environment(pid, {MESH_OPENCODE_ROUTE_SOCKET})]:
      [(values, identity)]; [`Unbound] for [UnboundDefault]. *)

  val read_receipt_route : known_agent:string -> json -> json -> (json, [ `Unbound | `Failed of G7b_error.t ]) result
  (** [accountswitch.read_opencode_route(address, identity)]: a
      [[conversation, state]] pair or [null]. *)

  val accounts_program : string -> json -> json G7b_error.r
  (** [_accounts_program(name, ..., request=...)] (the OpenCode lineage
      checkpoint): [Accounts_unavailable] when the helper refuses. *)

  val resume_argv : kind:string -> session_id:json -> original_command:string option -> context option -> string list G7b_error.r
  (** [_resume_argv({"type", "session_id"[, "argv": shlex.split(original_command)]}, context)]. *)

  type resume_runtime
  val prepare_resume_runtime : known_agent:string -> context -> resume_runtime G7b_error.r
  (** [_pi_runtime(_profile_environ(context, "pi"))]. *)

  val resume_runtime_command : string -> resume_runtime -> json -> string G7b_error.r
  (** [_pi_command(command, runtime, session_dir)]. *)

  val receipt_command : known_agent:string -> command:string -> cwd:string -> context -> (string * string option) G7b_error.r
  (** [_opencode_command(command, cwd, _profile_environ(context), require_v2=True, profile=context, require_lock=True)]. *)

  val receipt_peer_matches :
    known_agent:string -> identity:json -> observed:json -> shell_pid:json -> context -> bool G7b_error.r
  (** [accountswitch.opencode_resume_peer_matches]: [unset], the context's
      unset variables but [OPENCODE_CONFIG_CONTENT]. *)

  val write_checkpoint : request_id:string -> json -> unit G7b_error.r
  (** The verified target's evidence written atomically beside the fence
      ([<fence>.checkpoint], directory synced), before the composer is
      acknowledged. *)

  val resume_listener :
    operation:string ->
    conversation:string ->
    verify_peer:(json -> bool G7b_error.r) ->
    (string -> unit G7b_error.r) ->
    unit G7b_error.r
  (** [accountswitch.opencode_resume_listener]: a private socket open while
      the body runs (given its address); once the body succeeded, waits (15
      s) for one composer report that [verify_peer] accepted. *)
end

(** {1 The restart} *)

val operator_status_matches : interrupt:bool -> json -> bool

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
  interrupt : bool;
  operator : bool;  (** [initiator == "operator"]: recheck identity and require idle unless interruption was confirmed. *)
}

(** The [switch] argument of [replace_session]: a legacy switch (one copy
    between account folders, no fence) or a native one. *)
type 'context switch = Legacy of legacy_switch | Native of 'context native_switch

module Make (E : ENV) : sig
  val stop_agent :
    ?phase:G7b_launch.Phase.t ->
    ?settings_binding:json ->
    ?profile_binding:json ->
    ?fence:acquired Fence.t * Stop_state.t ->
    source:json ->
    known_agent:string ->
    unit ->
    Held_across_stop.t G7b_error.r
  (** [_stop_agent], then the holder carried ([E.hold_across_stop]); when
      the carry fails, [not_started_again]. [profile_binding]: the source's
      bound profile context (a native switch), whose process the host must
      find in the foreground. *)

  val start_in_place :
    ?phase:G7b_launch.Phase.t ->
    ?context:E.context ->
    ?expected_identity:json ->
    ?validate_default_target:bool ->
    ?pin_cwd:bool ->
    ?fence:acquired Fence.t ->
    source:json ->
    Held_across_stop.t ->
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
  (** [_start_in_place] in the incarnation the stop left. An [Ok], or a
      [start_if] sent whose reply was lost, keeps the carried holder. *)

  val settle : Held_across_stop.t -> unit
  (** The end of the restart that made the stop, once: [E.keep_hold] when a
      start was acknowledged or left uncertain, [E.release_hold] otherwise.
      [relaunch_in_place] settles itself; a caller of [stop_agent] alone
      settles. *)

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
    ?switch:E.context switch ->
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
  (** [relaunch_in_place]: for a restart or a legacy switch,
      [_relaunch_in_place]; for a native switch, the fence saved and
      acquired ({!fenced}), then [_relaunch_in_place]'s native path: every
      check before the bound stop, the carry, the target profile revalidated,
      the target started (OpenCode: verified by its composer's report, its
      lineage epoch saved), or the source resumed ([Switch_undone],
      [Recovery_failed]). *)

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
    ?switch:E.context switch ->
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
  (** [replace_session]: in place when the host can ([relaunch_in_place]; a
      Pi native switch too), else by a new session (never for a native
      switch, refused before anything stops). *)

  val receipt_checkpoint_peer : known_agent:string -> json -> shell_pid:json -> E.context -> json -> bool G7b_error.r
  (** [_opencode_checkpoint_peer(identity, shell_pid, context, target_identity)]:
      the host observes the reporter's process alone, the context's roots are
      still [target_identity], and {!ENV.receipt_peer_matches}. *)

  val save_opencode_epoch : creation_receipt:string -> json -> json -> unit G7b_error.r
  (** [_save_opencode_epoch(creation_receipt, request, native_id)]. *)

  val foreground_process_identity : source:json -> json -> json G7b_error.r
  val settings_process_binding : source:json -> json -> json G7b_error.r
end

val relaunches_in_place : json -> bool
val relaunches_bound_in_place : json -> bool
val stop_refusal_text : string -> name:string -> string option
val not_started_again : string -> G7b_error.t
