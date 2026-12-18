(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What an approved session action does (server.py [_execute_session_action])
    and the account switch it may be ([_switch_request] when it is asked,
    [_switch_session] once approved): every check made before the source is
    stopped, in the Python's order, then [replace_session] (the relaunch
    library) with a legacy or native switch.

    The legacy switch holds its durable marker ([_legacy_switch_begin]) from
    before the stop until its outcome is known; whether it is released as
    completed follows the Python's table exactly (a release that fails
    replaces the outcome). Every effect is a parameter. *)

type json = Yojson.Safe.t

(** A refusal of [mesh-platform accounts] ([AccountsUnavailable]) with the
    candidates an ambiguous name matched. *)
type accounts_failure = { message : string; code : string option; candidates : json list option }

val accounts_error : accounts_failure -> G7b_error.t

module type ENV = sig
  include G7b_host.HOST

  type context
  (** A bound profile context ([_switch_profile_context]'s dict). *)

  val context_json : context -> json

  val with_conversation : context -> json -> context
  (** [context["conversation"] = id]. *)

  type lease
  (** The legacy switch marker [_legacy_switch_begin] holds. *)

  val log : string -> unit
  val platform : string  (** [sys.platform] *)

  val native_profile_mode : unit -> bool
  val describe : json -> json  (** [_describe_with_hooks(listed)] *)

  val is_dir : string -> bool
  val allows_cwd : string -> bool

  (* a create *)
  val agent_enabled : string -> bool  (** [preset in AGENT_PRESETS] *)

  val stored_options : string -> string list G7b_error.r
  val agent_type : string -> string G7b_error.r
  val effective_launch : string -> string list -> string list G7b_error.r
  val resumable : string -> bool  (** [agent in RESUMABLE_AGENT_PRESETS] *)
  val settings_available : known_agent:string -> bool
  val configuration_conversation_required : known_agent:string -> bool
  val profile_policy : known_agent:string -> G7b_launch.profile_policy option
  val profile_policies : unit -> (string * G7b_launch.profile_policy) list

  val new_uuid : unit -> string
  val client_policy : known_agent:string -> G7b_launch.client_policy
  val choose_session : known_agent:string -> new_uuid:(unit -> string) -> string list ->
    string list * (string * string * string) option
  val new_session : G7b_launch.start -> string G7b_error.r

  (* a restart or settings change *)
  val restart_profile_context : source:json -> account:string option -> known_agent:string -> context option G7b_error.r
  val conversation_found_in_root : root:json -> kind:string -> sid:json -> bool G7b_error.r
  val resume_argv : ?strict:bool -> json -> context option -> string list G7b_error.r
  val settings_process_binding : source:json -> json -> json G7b_error.r

  val settings_program : mode:string -> agent:string -> argv:json -> (string * json) list -> json G7b_error.r
  (** [_session_settings_program]. *)

  val conversation_found : kind:string -> sid:json -> account:string option -> bool G7b_error.r

  val replace_session :
    ?phase:G7b_launch.Phase.t ->
    ?switch:context G7b_relaunch.switch ->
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

  val forget_live : string -> json -> unit G7b_error.r

  val confirm_operator_restart : source:json -> previous:json -> unit G7b_error.r
  (** Confirm the resumed foreground conversation after the host accepts the launch. *)

  (* an account switch *)
  val declared_accounts : unit -> unit G7b_error.r
  val accounts_projection : unit -> json list
  val account_label : string -> string -> string
  val accounts_file_state : unit -> string  (** [_ACCOUNTS["file"]] *)

  val accounts_file : string
  val account_environment : string option -> string -> json G7b_error.r

  val switch_profile_context :
    account:json -> kind:string -> revision:json -> ?observed:json -> ?source:json -> unit -> context G7b_error.r

  val validate_switch_binding : json -> source:json -> from_account:json -> account:json -> json option
  (** [Requests._switch_binding]: [None] when it raises [ValueError]. *)

  val native_switch_has_conversation : kind:string -> sid:json -> context -> bool G7b_error.r
  val carry_env : string -> (string * json) list
  val work_command : string -> string option

  val helper_snapshot : ?max_bytes:int -> string option -> (json, accounts_failure) result G7b_error.r
  (** [_carry_helper_snapshot]: (path, identity, digest), or its refusal;
      the outer error is a cancellation or another exception. *)

  val accounts_program :
    ?program:json ->
    ?timeout:float ->
    ?env:json ->
    ?request:json ->
    string list ->
    (json, accounts_failure) result G7b_error.r
  (** [_accounts_program]: a dict, or the refusal ([AccountsUnavailable]). *)

  val legacy_switch_begin : item:json -> raw:json -> lease G7b_error.r
  val legacy_phase : lease -> G7b_launch.Phase.t
  val legacy_switch_end : lease -> completed:bool -> unit G7b_error.r

  (* OpenCode *)
  val profile_environ : context -> string -> json
  val opencode_profiles_idle : json list -> bool G7b_error.r
  val opencode_resolved : json -> (json * json) G7b_error.r
  val opencode_version : json -> json -> json G7b_error.r

  val with_transfer_storage : (string * string * string -> 'a G7b_error.r) -> 'a G7b_error.r option
  (** The receipt directory and the two scratch runtimes of a transfer, given
      to the function, the runtimes removed once it returned; [None] when they
      cannot be made (the function is not called). *)

  val home : string
  val work_child_env : unit -> json
  val conf_dir : string
end

val session_account : json -> string option
(** [session_account]. *)

val accounts_digest : json -> bool
val is_printable : string -> bool
(** [str.isprintable]: {!G7b_pystr.is_printable}. *)

val guessed_source : json -> bool
val shown_accounts : json list -> string
val switch_refusal : string -> string -> G7b_error.t
(** [_switch_refusal]: a 400 whose text is [json.dumps({"error": {...}})]. *)

val py_dumps : json -> string
(** [json.dumps] with its default separators and [ensure_ascii]. *)

module Make (E : ENV) : sig
  val native_switch_platform_qualified : string -> bool
  val native_switch_available : json -> json -> bool
  val switch_conversation : json -> json -> json option
  val session_action_entry : json -> json -> json option
  val session_control_conversation : json -> json option -> json option
  val session_control_entry : json -> json option G7b_error.r
  val operator_restart_source : id:json -> created:json -> conversation:json -> pid:json -> json G7b_error.r

  val switch_target : json -> string -> json G7b_error.r
  (** [_switch_target(name, kind)]: [{"id", "label"}]. *)

  val switch_request : json -> json -> (json * string * json option) G7b_error.r
  (** [_switch_request(source, body)]: the choice, the current account, the
      native binding. *)

  val opencode_next_epoch : ?program:json -> string -> json -> json -> (string * int) G7b_error.r

  val prepare_opencode_carry :
    item:json -> raw:json -> E.context -> E.context -> (json -> (json * json) G7b_error.r) G7b_error.r
  (** [_prepare_opencode_carry]: the checks before the stop, and the carry
      (given the fence's evidence) that rechecks both executables and runs
      [_carry_fenced_opencode]. *)

  val switch_session : json -> json -> json -> string list -> json option -> json G7b_error.r
  (** [_switch_session(item, raw, conversation, argv, observed_agent)]. *)

  val validate_create : json -> unit G7b_error.r
  (** Check requested working directory and backend-specific create options
      before publishing the pending request for approval. *)

  val execute : json -> create_nonce:string option -> json G7b_error.r
  (** [_execute_session_action]. *)
end
