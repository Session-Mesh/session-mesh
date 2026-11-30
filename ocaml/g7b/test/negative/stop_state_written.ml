(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Only stop_agent records that a fenced stop started. *)
let mark (s : G7b_relaunch.Stop_state.t) = s.started <- true
