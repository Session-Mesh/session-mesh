(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the lifecycle routes
   answered on Front_lifecycle (Lifecycle_routes.routes), for
   the lifecycle differential tests. mesh-web binds them in its
   production composition. The bound
   session-action routes (Session_action_routes.routes) too; mesh-web binds
   them as well (tests/web-front-session-actions.test.ts checks mesh-web). *)

let extra_native ~sw ~env ~config =
  Lifecycle_routes.extra_native ~sw ~env ~config @ Session_action_routes.extra_native ~sw ~env ~config

let () = Front_main.run ~extra_native ~native_events:false ()
