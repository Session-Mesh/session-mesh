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
  native_events:bool ->
  ?native_config:bool ->
  unit ->
  unit
(** [native_events]: also answer [POST /api/event] on a state hub
    ({!State_routes.event_routes}). [mesh-web] passes [false]; only the test
    server of [web/test] passes [true]. [native_config] (false by default):
    also answer the four [/api/config] writes on the configuration owner
    ({!Config_routes}); only the test server [web/test/front_config_web] sets
    it. *)
