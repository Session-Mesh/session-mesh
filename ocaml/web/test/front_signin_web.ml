(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-web with the sign-in group answered by the front (Signin_routes), for
   tests/web-front-signin-differential.test.ts. *)

let () = Front_main.run ~native_events:false ~native_signin:true ()
