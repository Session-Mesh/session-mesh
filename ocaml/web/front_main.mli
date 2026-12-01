(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The body of [mesh-web]: read the environment, listen, admit, dispatch. *)

val run :
  ?native_wake:bool ->
  ?native_push:bool ->
  ?push_listing:(unit -> Yojson.Safe.t option) ->
  ?native_config:bool ->
  native_events:bool ->
  unit ->
  unit
(** [native_events]: also answer [POST /api/event] on a state hub
    ({!State_routes.event_routes}). [native_wake] (default [false]): also own
    the agent mail wakes ({!Mail_wake}) and answer {!Mail_routes} on them,
    with the open queue's agent routes ({!Open_routes}).
    [native_push] (default [false]): answer {!Push_routes} on a push owner
    ({!Push_owner}) with the HTTPS client {!Push_https}; with
    [push_listing] (the listing [sessions()] answers, [None] when unreadable)
    also run the notifier on it ({!Push_watcher}) when [MESH_PUSH] is not
    ["0"]. [native_config] (false by default): also answer the four
    [/api/config] writes on the configuration owner ({!Config_routes}).
    [mesh-web] passes none of them; only the test servers of [web/test] do. *)
