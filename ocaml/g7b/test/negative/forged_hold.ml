(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)
(* Only stop_agent carries the holder: the proof cannot be built from a stop. *)
let forged (stopped : G7b_relaunch.Stopped.t) : G7b_relaunch.Held_across_stop.t =
  { stopped; release = ignore; started = false; settled = false }
