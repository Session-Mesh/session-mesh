(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)
(* A start in place needs the conversation holder its stop carried over: the
   incarnation an acknowledged stop left is not enough. *)
module Start (E : G7b_relaunch.ENV) = struct
  module R = G7b_relaunch.Make (E)

  let start ~source (stopped : G7b_relaunch.Stopped.t) =
    R.start_in_place ~source stopped ~cwd:"/w" ~command:"c" ~agent:None ~known_agent:"claude" ~notice:None
      ~vibe:None ~account:None ~account_env:`Null ()
end
