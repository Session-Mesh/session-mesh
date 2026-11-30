(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must compile: the restore intent and the management witness used as intended. *)
module R = Respawn_snapshot
module M = Management_ledger

module Store = struct
  type t = string option ref

  let with_lock _ f = f ()
  let read t = match !t with None -> `Missing | Some s -> `Text s
  let write_best_effort _ _ = false
  let write_required _ _ = Error "read-only"
end

module S = R.Make (Store)

let restore file entry nonce ~created =
  match R.Restore.classify entry with
  | R.Restore.Unmarked offer -> (
      match S.begin_restoring file offer nonce with
      | Ok intent -> Result.is_ok (S.bind_restoring file intent ~created)
      | Error _ -> false)
  | R.Restore.Intent offer -> Result.is_ok (S.withdraw_restoring file offer)
  | R.Restore.Bound _ -> false

let witness state =
  M.Witness.observe state ~disk:[] (M.Listed { mesh = []; external_ = []; order = None }) ~recovery:(`List []) ~now:0.

let unavailable state = M.Witness.unavailable state ~disk:[] M.Unavailable ~recovery:(`List []) ~now:0.
