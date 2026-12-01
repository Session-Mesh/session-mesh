(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The body of [mesh-web]: read the environment, listen, admit, dispatch. *)

val run :
  ?native_history:History_routes.live_where ->
  native_events:bool ->
  ?native_config:bool ->
  unit ->
  unit
(** [native_events]: also answer [POST /api/event] on a state hub
    ({!State_routes.event_routes}). [mesh-web] passes [false]; only the test
    server of [web/test] passes [true]. [native_config] (false by default):
    also answer the four [/api/config] writes on the configuration owner
    ({!Config_routes}); only the test server [web/test/front_config_web] sets
    it.

    [native_history]: also answer the four History routes on a History owner
    ({!History_routes}), with this liveness check for DELETE. [mesh-web]
    passes none; only the test server [web/test/front_history_web.exe] passes
    one. *)
