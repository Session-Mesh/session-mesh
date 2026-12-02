(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with every optional native
   group of Front_main.run at once (listing, configuration, History, wake,
   push, sign-in, lifecycle and session actions; the kill and the discard on the
   listing's hub, POST /api/new on the launch owner and
   POST /api/restore on the restore owner, the session actions and their
   GET /api/session-actions/@self/accounts on the listing's alias cache). The
   dispatch refuses to start when a route is bound twice or a native handler
   has no route, so starting it checks that the groups share the closed route
   table (tests/web-front-all-groups.test.ts). *)

let on_listing o ~sw ~env ~config =
  Lifecycle_routes.on_listing_restore o ~sw ~env ~config @ Session_action_routes.on_listing o ~sw ~env ~config

let () =
  Front_main.run ~extra_native:Lifecycle_routes.extra_native ~native_on_listing:on_listing
    ~native_listing:true ~native_config:true
    ~native_history:(fun _ _ -> None)
    ~native_wake:true ~native_push:true ~native_signin:true ~native_events:true ()
