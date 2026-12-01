(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the push routes answered
   on a push owner (Push_owner, Push_routes), for
   tests/web-front-push-differential.test.ts. mesh-web itself keeps them
   forwarded while server.py's notifier writes push.json. *)

let () = Front_main.run ~native_push:true ~native_events:false ()
