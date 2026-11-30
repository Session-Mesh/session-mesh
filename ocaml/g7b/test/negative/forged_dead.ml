(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A relaunch needs the proof that the old agent process is gone. *)
let forged : G7b_adopt.Dead.t = { pid = `Int 1 }
