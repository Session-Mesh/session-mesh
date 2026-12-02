(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The effects of the session-action requests on the front: an agent's
    request ([GET] and [POST /api/session-actions/@self/request]) and the
    execution of an approved create, restart or settings change
    ([_execute_session_action]), over {!Front_session_actions.Unwired} for
    the rest (the account switch's execution, the operator's switch).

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
      bound to, read in [/proc]), [_native_switch_has_conversation],
      [_conversation_found];
    - the execution: [stored_options], [launchplan.agent_type],
      [effective_launch], [uuid.uuid4], [new_session] (the launch owner),
      [_restart_profile_context], [_conversation_found_in_root],
      [_resume_argv], [replace_session] ({!Session_relaunch}) and
      [respawn.forget_live].

    {b Not executed}: an approved account switch. [replace_session] with a
    switch answers a 500 ["not wired natively: ..."], and the effects a
    switch needs before it (the legacy marker, the helper snapshot) are
    {!Front_session_actions.Unwired}: the request fails before anything is
    stopped.

    {b Deviations} (each fails closed):
    - [discover.opencode_session_exists] is not ported: a native OpenCode
      switch request fails (500) where server.py looks for the conversation;
    - [_switch_profile_context] of an observed process on macOS
      ([_darwin_switch_observation], the Pi overlay observation) is not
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

(** {1 Pieces, for the tests} *)

val sys_platform : string
(** [sys.platform]: ["linux"], ["darwin"] or ["unknown"]. *)

val relaunches_bound_in_place : json -> bool
(** [_relaunches_bound_in_place(raw)]. *)

val overlay_matches : overlay:string -> conf_dir:string -> profile:string -> bool
(** [pimcp.profile_overlay_matches]. *)

val observe_default :
  proc_root:string ->
  kind:string ->
  json option ->
  (Account_context.context * Account_context.binding) option G7b_error.r
(** The default account's context of the observed foreground agent
    ([accountswitch.process_default_context], read under [proc_root]): 409
    ["Default account context is unavailable; nothing was stopped"] for
    another agent, a background one, macOS, or a process whose [/proc]
    entries cannot be read. *)
