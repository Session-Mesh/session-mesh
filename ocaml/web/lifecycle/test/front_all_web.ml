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
   POST /api/restore on the restore owner, POST /api/adopt on the adopt owner,
   the session actions on the listing's describer and alias cache and on the
   same launch owner, which runs an approved request, and the listing's pending
   session requests on the same store). The dispatch refuses to start when a
   route is bound twice or a native handler has no route, so starting it checks
   that the groups share the closed route table
   (tests/web-front-all-groups.test.ts). *)

(* one launch owner: the launch, the restore, the adoption and the session actions' execution *)
let on_listing o ~sw ~env ~config =
  let lifecycle = Lifecycle_routes.lifecycle_of ~env ~config in
  let launch = Lifecycle_routes.launch_owner o ~env ~config lifecycle in
  Adopt_routes.with_launch o ~sw ~lifecycle ~launch @ Session_action_routes.with_launch o ~sw ~env ~config ~launch

let () =
  Front_main.run ~extra_native:Lifecycle_routes.extra_native ~native_on_listing:on_listing
    ~native_listing:true ~native_config:true
    ~native_history:(fun _ _ -> None)
    ~native_wake:true ~native_push:true ~native_signin:true ~native_events:true ()
