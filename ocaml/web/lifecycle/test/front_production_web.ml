(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web's own body (Front_composition.run)
   with the opt-in that makes it the owner of the session-request store
   (tests/web-front-production-composition.test.ts). *)

let () = Front_composition.run { Front_composition.own_session_actions = true }
