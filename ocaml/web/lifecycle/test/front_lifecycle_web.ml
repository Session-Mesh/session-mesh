(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the lifecycle routes
   answered on Front_lifecycle (Lifecycle_routes.routes), for
   tests/web-front-lifecycle-differential.test.ts. mesh-web itself keeps them
   forwarded while server.py writes the same files behind it. *)

let () = Front_main.run ~extra_native:Lifecycle_routes.extra_native ~native_events:false ()
