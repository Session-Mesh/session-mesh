(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The proofs used as intended: read, never built. *)
let created (s : G7b_relaunch.Stopped.t) = s.created
let fence_id (f : G7b_relaunch.acquired G7b_relaunch.Fence.t) = G7b_relaunch.Fence.fence_id f
let nonce (i : G7b_restore.Intent.t) = i.nonce
let refused (s : G7b_relaunch.Stop_state.t) = G7b_relaunch.Stop_state.stop_refused s
let ready_created (r : G7b_relaunch.Target_ready.t) = r.created

let native : unit G7b_relaunch.switch =
  Native
    { target = None; carry = Carry (fun () -> Ok ()); source_context = (); target_context = (); request_id = "r"; operator = false }
