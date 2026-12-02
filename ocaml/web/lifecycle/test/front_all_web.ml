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
   POST /api/restore on the restore owner, POST /api/adopt on the adopt owner). The dispatch refuses to start when a
   route is bound twice or a native handler has no route, so starting it
   checks that the groups share the closed route table
   (tests/web-front-all-groups.test.ts). *)

let extra_native ~sw ~env ~config =
  Lifecycle_routes.extra_native ~sw ~env ~config
  @ Session_action_routes.extra_native ~sw ~env ~config

let () =
  Front_main.run ~extra_native ~native_on_listing:Adopt_routes.on_listing
    ~native_listing:true ~native_config:true
    ~native_history:(fun _ _ -> None)
    ~native_wake:true ~native_push:true ~native_signin:true ~native_events:true ()
