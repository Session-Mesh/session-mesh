(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A source counts as retired only after an acknowledged kill_if. *)
let forged : G7b_relaunch.Retired.t = { name = "w"; created = `Int 1 }
