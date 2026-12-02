(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [POST /api/adopt] and the idle watcher (server.py [api_adopt],
    [resume_target], [_stop_and_relaunch], [_wait_dead], [PENDING], [DONE],
    [RESUMING], [load_pending], [save_pending], [idle_watcher]):
    {!G7b_adopt.Make} on the front's effects:

    - the listing producer the hub runs ([sessions()]: one more round on a
      fresh host read, whose [external] rows are the terminals outside the
      mesh);
    - the launch owner ({!Launch_owner}: [new_session], and the launch path's
      helpers without an account context, {!Launch_owner.adopt_effects});
    - [Restore_launch.resume_argv] with no context ([_resume_argv(agent)]);
    - [os.kill(pid, SIGTERM)], [/proc/<pid>/stat] ([discover.read_stat]);
    - [pending.json] in the configuration directory ([fsutil.atomic_write],
      mode 0600).

    One instance per server holds [PENDING], [RESUMING] and [DONE]; the
    request handler and the watcher's fiber share it (Eio fibers of one domain,
    as Python's coroutines share the dicts). After each change a copy goes to
    the listing ({!Listing_idle}): the [pending] flag of an [external] row and
    the listing's [moved].

    {b Trust boundary.} An adoption stops a process of the owner's account
    (SIGTERM to the agent pid the listing found in a terminal outside the
    mesh) and starts its conversation again in a new mesh session through the
    PTY host, with a session token issued for its name and nonce and the
    launch's identity claim (the launch owner's). Everything the relaunch
    needs is checked before the stop; only a positive integer pid is ever
    signalled.

    {b Deviations.} A [pending.json] whose value is not an object is ignored
    (Python's [load_pending] raises [AttributeError] and the server does not
    start). Where [/proc] is absent (macOS), [read_stat] cannot see a zombie:
    a process is gone when [kill(pid, 0)] says so. *)

type t

val create :
  lifecycle:Front_lifecycle.t ->
  launch:Launch_owner.t ->
  sessions:(unit -> Front_state.listing) ->
  idle:Listing_idle.t ->
  unit ->
  t
(** Loads [pending.json] ([load_pending]) and publishes it to [idle]. *)

val start : sw:Eio.Switch.t -> t -> unit
(** Forks the idle watcher ([idle_watcher]: a round every 5 s), stopped with
    [sw]. *)

val adopt : t -> body:string -> G7b_body.reply G7b_error.r
(** [api_adopt]. [body]: at most {!G7b_body.body_max} + 1 bytes. *)
