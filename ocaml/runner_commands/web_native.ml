(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-web: the front server. It listens where server.py would (MESH_HOST,
   MESH_PORT), answers its own and the native routes, and forwards every other
   request to server.py started with MESH_FRONT=1 and MESH_FRONT_OWNS_STATE=1,
   on its Unix socket. It is
   the only owner of the session-request store and of the state the listing
   serves (Front_composition.mesh_web): server.py, behind it, opens none of
   it. *)

let run arguments =
  let argv = Array.of_list (Sys.argv.(0) :: arguments) in
  Front_composition.run ~argv ~native_dictation:true Front_composition.mesh_web
