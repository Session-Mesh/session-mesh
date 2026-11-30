(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: withdrawing the intent of an offer whose session was created and bound.
   Withdrawing is for an intent whose creation was refused; a bound session exists. *)
module R = Respawn_snapshot

let withdraw state entry =
  match R.Restore.classify entry with
  | R.Restore.Bound offer -> R.Restore.withdraw state offer
  | _ -> Error `No_such_offer
