(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with POST /api/event answered
   on the state hub (State_routes.event_routes). mesh-web binds it with the
   native listing. The event fault vectors need exactly two host reads,
   without interference from the background listing worker. *)

let () = Front_main.run ~native_events:true ()
