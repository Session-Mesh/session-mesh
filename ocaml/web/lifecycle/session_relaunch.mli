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

    The native account switch's effects: the fence evidence, and for
    OpenCode the route of the bound source ([_assert_opencode_switch_route]),
    the lineage checkpoint ([_accounts_program("opencode-checkpoint")]), the
    composer's report on a private Unix socket and the verified target's
    checkpoint beside the fence ({!Session_opencode_effects}). *)

type json = Yojson.Safe.t

type switch_context =
  account:json -> kind:string -> revision:json -> ?observed:json -> ?source:json -> ?configuration_only:bool -> unit -> json G7b_error.r
(** [_switch_profile_context]. *)

type t

val settle_hold : (unit -> unit) -> unit
(** How the relaunch keeps or releases the identity registry's hold
    ([Listing_files.keep_hold], [release_hold]) in its [finally]: on a system
    thread, shielded from cancellation, so a restart cancelled when the
    server stops still settles it, as Python's synchronous [finally]. *)

val create :
  launch:Launch_owner.t ->
  view:View_accounts.t ->
  describe:(prune:bool -> json list -> json list) ->
  conf_dir:string ->
  switch_context:switch_context ->
  accounts_program:(string list -> json -> json G7b_error.r) ->
  t
(** [accounts_program args request]: [_accounts_program( *args, request=request)],
    [Accounts_unavailable] when the helper refuses. *)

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

val recover_opencode_checkpoint : t -> (module G7b_host.HOST) -> json -> json -> unit G7b_error.r
(** [_recover_opencode_checkpoint(evidence, fence)] for a checkpoint: the
    target profile's context, the checkpoint's process still the session's
    foreground OpenCode under it ([_opencode_checkpoint_peer]), its live
    route on the carried conversation, then the lineage epoch saved again
    ([_save_opencode_epoch]). Any doubt is an [Error]. *)
