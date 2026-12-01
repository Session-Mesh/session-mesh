(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with POST /api/event answered
   on the state hub (State_routes.event_routes), for
   tests/web-front-state-differential.test.ts. mesh-web itself keeps the route
   forwarded while server.py owns the event state its listing reads. *)

let () = Front_main.run ~native_events:true ()
