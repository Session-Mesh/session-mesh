(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: a birth date bound to an offer that has no restore intent. The session of
   an unmarked offer was never created by a durable intent, so nothing identifies it. *)
module R = Respawn_snapshot

let bind state entry ~created =
  match R.Restore.classify entry with
  | R.Restore.Unmarked offer -> R.Restore.bind state offer ~created
  | _ -> Error `No_such_offer
