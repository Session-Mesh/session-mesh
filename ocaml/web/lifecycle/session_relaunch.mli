(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** server.py's [replace_session] for an approved restart or settings change
    ({!G7b_relaunch.Make}) on the front's effects: the PTY host, the launch
    owner's preparation and start commands ([_prepared_launch],
    [claudewake]), [mesh.json]'s arrangement carried to the new incarnation
    ([organize.carry]) and the identity registry's holder carried across the
    stop ({!Listing_files.hold_across_stop}).

    {b Boundaries touched.} A relaunch stops the agent ([stop_agent_if]) or
    retires the session ([kill_if]) and starts the resumed conversation with
    the session's account environment. Every check that can fail runs before
    the stop, in the Python's order.

    {b Not wired.} The native account switch's effects (the fence, the
    OpenCode checkpoint, route and composer report, [_accounts_program]):
    each answers a 500 ["not wired natively: ..."]; the caller refuses a
    switch before any of them can run, so nothing is stopped. *)

type json = Yojson.Safe.t

type switch_context =
  account:json -> kind:string -> revision:json -> ?observed:json -> ?source:json -> unit -> json G7b_error.r
(** [_switch_profile_context]. *)

type t

val create :
  launch:Launch_owner.t ->
  view:View_accounts.t ->
  describe:(prune:bool -> json list -> json list) ->
  conf_dir:string ->
  switch_context:switch_context ->
  t

val restart_profile_context :
  t -> source:json -> account:string option -> known_agent:string -> switch:bool -> json option G7b_error.r
(** [_restart_profile_context(source, account, known_agent, switch)]. *)

val switch_root_identity : json -> json G7b_error.r
(** [_switch_root_identity(context)]: the roots' [(st_dev, st_ino)] as JSON
    lists; 409 ["Account folder unavailable"]. *)

val replace_session :
  t ->
  (module G7b_host.HOST) ->
  ?phase:G7b_launch.Phase.t ->
  ?switch:json G7b_relaunch.switch ->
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
(** [replace_session(...)], with an account switch or not. *)
