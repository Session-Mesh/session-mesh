(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the hub's event route and
   the agent mail wakes (Mail_wake, Mail_routes) native, for
   tests/web-front-wake-differential.test.ts. mesh-web itself keeps these
   routes forwarded while server.py's dispatcher owns the mailbox's wakes. *)

let () = Front_main.run ~native_wake:true ~native_events:true ()
