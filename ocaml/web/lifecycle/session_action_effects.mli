(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The effects of an agent's session-action request
    ([GET] and [POST /api/session-actions/@self/request]) on the front: the
    part of {!Front_session_actions.PENDING} these two routes reach, over
    {!Front_session_actions.Unwired} for the rest (the execution of an
    approved action, which stays forwarded).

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
      [_conversation_found].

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
  deps:Launch_owner.deps ->
  view:View_accounts.t ->
  describe:(prune:bool -> json list -> json list) ->
  platform:string option ->
  conf_dir:string ->
  t
(** [deps]: the launch owner's (settings, options, catalogue, the accounts
    program, the process environment). [platform]: [mesh-platform] as
    [work_command] finds it. *)

val pending : t -> (module G7b_host.HOST) -> (module Front_session_actions.PENDING)

(** {1 Pieces, for the tests} *)

val sys_platform : string
(** [sys.platform]: ["linux"], ["darwin"] or ["unknown"]. *)

val relaunches_bound_in_place : json -> bool
(** [_relaunches_bound_in_place(raw)]. *)

val overlay_matches : overlay:string -> conf_dir:string -> profile:string -> bool
(** [pimcp.profile_overlay_matches]. *)
