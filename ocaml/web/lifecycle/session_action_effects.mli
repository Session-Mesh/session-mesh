(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The effects of the session-action requests on the front: an agent's
    request ([GET] and [POST /api/session-actions/@self/request]) and the
    execution of an approved create, restart, settings change or account
    switch ([_execute_session_action]), and the operator's switch's own
    effects, over {!Front_session_actions.Unwired} for the rest.

    Real here, each as server.py does it:
    - the listing ([_describe_with_hooks]: the listing producer's describer)
      and [_session_control_status] (the observation, the settings program,
      [_settings_process_binding]);
    - [_session_settings_program] ([mesh-platform session-settings], four
      slots, 3 s), [AGENT_PRESETS], [RESUMABLE_AGENT_PRESETS],
      [AGENT_OPTIONS_REVISION], [stored_options], [LAUNCH_SETTINGS.allows_cwd],
      [os.path.isdir], [sys.platform], [discover.HOME], [CONF_DIR];
    - the aliases: [declared_accounts], [accounts_projection],
      [account_label], [_ACCOUNTS["file"]], [ACCOUNTS_FILE],
      [_accounts_program] (with its candidates), [account_environment];
    - the switch request: [_switch_profile_context] (the named profile's
      context, the default account's, and the foreground process they are
      bound to, read in [/proc]), [_native_switch_has_conversation] (for
      OpenCode, [discover.opencode_session_exists] in the profile's store),
      [_conversation_found];
    - the execution: [stored_options], [launchplan.agent_type],
      [effective_launch], [uuid.uuid4], [new_session] (the launch owner),
      [_restart_profile_context], [_conversation_found_in_root],
      [_resume_argv], [replace_session] ({!Session_relaunch}) and
      [respawn.forget_live];
    - the account switch ({!Session_switch_effects}, and for OpenCode
      {!Session_opencode_effects}: [_profile_environ],
      [opencode_profiles_idle], [agentmcp.opencode_resolved] and
      [opencode_version], the transfer's storage) and the fence recovery's
      [_recover_opencode_checkpoint];
    - the operator's switch: [discover.proc_start] of the process the
      browser named (as the listing reads it) and
      [_profile_envelope("profiles.list", *_profile_run("operator-switch",
      ...))] ({!G5_accounts_front.operator_profiles}, on the launch owner's
      helper slots).

    {b Deviations} (each fails closed):
    - [_switch_profile_context] of an observed Pi process on macOS
      (the Pi overlay observation) is not
      ported: refused with the 409 of an unbound context. *)

type json = Yojson.Safe.t

type t

val create :
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  launch:Launch_owner.t ->
  view:View_accounts.t ->
  describe:(prune:bool -> json list -> json list) ->
  platform:string option ->
  work_command:(string -> string option) ->
  install_dir:string ->
  conf_dir:string ->
  t
(** [launch]: the launch owner (its settings, options, catalogue, accounts
    program and process environment, and the [new_session] an execution
    calls: the same owner as [POST /api/new] and [POST /api/restore]). [platform]: [mesh-platform] as
    [work_command] finds it. *)

val pending : t -> (module G7b_host.HOST) -> (module Front_session_actions.PENDING)

val listed_requests : t -> json list -> json list
(** The pending requests ([Requests.pending()]) as the listing's
    [sessionRequests] shows them to the owner: each one through
    [_with_account_labels] ([Requests.public], and for an account switch
    [account_label] and [from_label]) then [_with_launch_options] (for a create
    with a preset, [options], the stored tokens [shlex.join]ed, [""] when the
    options file cannot be read, and [options_revision]), from the alias cache
    and the launch options the decision reads. Never the claim nonces, the
    switch binding nor a settings change's conversation. A switch whose
    source is not an object with an [agent] raises (server.py's [KeyError]):
    the caller keeps the listing's last value. From a fibre: it calls the
    configuration owner. *)

(** {1 Pieces, for the tests} *)

val sys_platform : string
(** [sys.platform]: ["linux"], ["darwin"] or ["unknown"]. *)

val relaunches_bound_in_place : json -> bool
(** [_relaunches_bound_in_place(raw)]. *)

val overlay_matches : overlay:string -> conf_dir:string -> profile:string -> bool
(** [pimcp.profile_overlay_matches]. *)

val confirm_darwin_context :
  configuration_only:bool ->
  confirm:(key:string -> expected:string -> unset:string list -> bool G7b_error.r) ->
  kind:string -> context:json -> environ:(string * string) list -> unit G7b_error.r
(** Confirm the selected Claude/Codex layout without exporting environment values.
    The caller binds [confirm] to the foreground process incarnation. *)

val observe_default :
  ?configuration_only:bool ->
  proc_root:string ->
  kind:string ->
  json option ->
  (Account_context.context * Account_context.binding) option G7b_error.r
(** The default account's context of the observed foreground agent
    ([accountswitch.process_default_context], read under [proc_root]): 409
    ["Default account context is unavailable; nothing was stopped"] for
    another agent, a background one, macOS, or a process whose [/proc]
    entries cannot be read. *)
