(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The History owner of a front process, built from the environment as
    [server.py] builds its index: [HOME], [MESH_CONF_DIR], [MESH_CACHE_DIR],
    OpenCode's store ([Mesh_history_sqlite]), the codex titles, and the
    database [history.sqlite] served in process ({!History_db_local}). Used by
    {!Front_main.run} with [~native_history:true] only. *)

type t

val create : unit -> t
(** @raise Invalid_argument when [MESH_CONF_DIR] or [MESH_CACHE_DIR] is
    relative. *)

val start : sw:Eio.Switch.t -> clock:_ Eio.Time.clock -> t -> unit
val shutdown : t -> unit

val history : t -> Front_history.t
(** The owner of the index, for the routes that read it beside the four
    ({!History_resume}). *)

val routes :
  ?accounts:History_accounts.t ->
  mgr:_ Eio.Process.mgr ->
  live_where:History_routes.live_where ->
  t ->
  Route_handler.native list
(** {!History_routes.routes}; [live_where] decides DELETE's "still running"
    409. [accounts] (default {!History_accounts.none}): the native account
    profiles, whose folders the History owner also indexes. *)
