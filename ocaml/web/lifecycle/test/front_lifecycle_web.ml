(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the lifecycle routes
   answered on Front_lifecycle (Lifecycle_routes.routes), for
   tests/web-front-lifecycle-differential.test.ts. mesh-web binds them in its
   production composition. The bound
   session-action routes (Session_action_routes.routes) too, for
   tests/web-front-session-actions-differential.test.ts. *)

let extra_native ~sw ~env ~config =
  Lifecycle_routes.extra_native ~sw ~env ~config @ Session_action_routes.extra_native ~sw ~env ~config

let () = Front_main.run ~extra_native ~native_events:false ()
