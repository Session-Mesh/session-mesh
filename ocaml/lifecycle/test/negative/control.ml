(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must compile: the restore intent and the management witness used as intended. *)
module R = Respawn_snapshot
module M = Management_ledger

let restore state entry nonce ~created =
  match R.Restore.classify entry with
  | R.Restore.Unmarked offer -> (
      match R.Restore.begin_ state offer nonce with
      | Ok (state, intent) -> (
          match R.Restore.bind state intent ~created with Ok (state, _bound) -> Some state | Error _ -> None)
      | Error _ -> None)
  | R.Restore.Intent offer -> Result.to_option (R.Restore.withdraw state offer)
  | R.Restore.Bound _ -> None

let witness state =
  M.Witness.observe state ~disk:[] (M.Listed { mesh = []; external_ = []; order = None }) ~recovery:(`List []) ~now:0.

let unavailable state = M.Witness.unavailable state ~disk:[] M.Unavailable ~recovery:(`List []) ~now:0.
