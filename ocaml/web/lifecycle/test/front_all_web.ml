(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with every optional native
   group of Front_main.run at once (listing, configuration, wake, push,
   sign-in, dictation, lifecycle, History and session actions). The routes on the listing are the
   production composition's (Front_composition.store_owner, the one mesh-web
   runs when its caller opts in): the request store opened first of all, one
   launch owner for POST /api/new, the restore, the rebind, the adopt, the
   History resume and the session actions' execution, the History routes on
   the listing's liveness, the listing's pending session requests on the
   same store, then, just before serving, the approved requests the store
   holds scheduled. The dispatch refuses to start when a route is bound twice or a native handler
   has no route, so starting it checks that the groups share the closed route
   table (tests/web-front-all-groups.test.ts). *)

let () =
  Front_main.run ~extra_native:Lifecycle_routes.extra_native ~native_store_owner:Front_composition.store_owner
    ~native_listing:true ~native_config:true ~native_wake:true ~native_push:true
    ~native_signin:true ~native_dictation:true ~native_events:true ()
