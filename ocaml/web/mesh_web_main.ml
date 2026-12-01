(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-web: the front server. It listens where server.py would (MESH_HOST,
   MESH_PORT), answers its own and the native routes, and forwards every other
   request to server.py started with MESH_FRONT=1, on its Unix socket. Opt-in:
   nothing starts it by default. *)

let () = Front_main.run ~native_events:false ()
