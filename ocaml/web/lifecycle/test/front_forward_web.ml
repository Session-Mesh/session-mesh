(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


(* Test server only, never installed: mesh-web without the store's owner
   (Front_composition.run with own_session_actions off), which answers its own
   routes and the native groups of every build and forwards the rest, the
   listing and the lifecycle included. For the tests of the forwarding itself
   (tests/web-front-proxy.test.ts, tests/web-front-static.test.ts), whose
   backend is a test double or a server.py that owns its store. *)

let () = Front_composition.run { Front_composition.own_session_actions = false }
