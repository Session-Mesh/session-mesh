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
let held_created (h : G7b_relaunch.Held_across_stop.t) = G7b_relaunch.Held_across_stop.created h

module Start (E : G7b_relaunch.ENV) = struct
  module R = G7b_relaunch.Make (E)

  let start ~source (held : G7b_relaunch.Held_across_stop.t) =
    R.start_in_place ~source held ~cwd:"/w" ~command:"c" ~agent:None ~known_agent:"claude" ~notice:None
      ~vibe:None ~account:None ~account_env:`Null ()
end

let native : unit G7b_relaunch.switch =
  Native
    { target = None; carry = Carry (fun () -> Ok ()); source_context = (); target_context = (); request_id = "r"; interrupt = false; operator = false }

let evidence (e : G7b_action_routes.matched G7b_action_routes.Evidence.t) = G7b_action_routes.Evidence.to_json e

module Operator (E : G7b_action_routes.ENV) = struct
  let decide id (c : E.claim) = E.decide_claimed id c
  let decision (o : E.owner) r = let module R = G7b_action_routes.Make (E) in R.decision o r
end
