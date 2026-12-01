(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The body of [mesh-web]: read the environment, listen, admit, dispatch. *)

type extra_native =
  sw:Eio.Switch.t ->
  env:Eio_unix.Stdenv.base ->
  config:Front_env.t ->
  Route_handler.native list
(** More native routes, built once the server's switch and environment exist
    (the test servers of the route groups bound outside [mesh-web]). *)

val run :
  ?extra_native:extra_native ->
  ?native_listing:bool ->
  ?native_history:History_routes.live_where ->
  ?native_config:bool ->
  native_events:bool ->
  unit ->
  unit
(** [native_events]: also answer [POST /api/event] on a state hub
    ({!State_routes.event_routes}). [mesh-web] passes [false]; only the test
    servers of [web/test] pass [true]. [native_listing] (false by default): the
    hub runs the native listing producer and answers [GET /api/sessions] and
    [POST /api/event] ({!Front_listing_wiring}). [native_config] (false by
    default): also answer the four [/api/config] writes on the configuration
    owner ({!Config_routes}).

    [native_history]: also answer the four History routes on a History owner
    ({!History_routes}), with this liveness check for DELETE. [mesh-web]
    passes none; only the test server [web/test/front_history_web.exe] passes
    one. *)
