(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A native target starts only once the carry succeeded and the target profile was revalidated. *)
let forged : G7b_relaunch.Target_ready.t = { created = `Float 2.; identity = `Null }
