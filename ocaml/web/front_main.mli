(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The body of [mesh-web]: read the environment, listen, admit, dispatch. *)

val run :
  ?native_listing:bool -> ?native_config:bool -> native_events:bool -> unit -> unit
(** [native_events]: also answer [POST /api/event] on a state hub
    ({!State_routes.event_routes}). [mesh-web] passes [false]; only the test
    servers of [web/test] pass [true]. [native_listing] (false by default): the
    hub runs the native listing producer and answers [GET /api/sessions] and
    [POST /api/event] ({!Front_listing_wiring}). [native_config] (false by
    default): also answer the four [/api/config] writes on the configuration
    owner ({!Config_routes}). *)
