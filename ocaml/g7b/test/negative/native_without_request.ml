(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A native switch carries the request id its fence evidence is durable under. *)
let switch : unit G7b_relaunch.switch =
  Native { target = None; carry = Carry (fun () -> Ok ()); source_context = (); target_context = (); interrupt = false; operator = false }
