(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The body of [mesh-web]: read the environment, listen, admit, dispatch. *)

val run : native_events:bool -> unit -> unit
(** [native_events]: also answer [POST /api/event] on a state hub
    ({!State_routes.event_routes}). [mesh-web] passes [false]; only the test
    server of [web/test] passes [true]. *)
