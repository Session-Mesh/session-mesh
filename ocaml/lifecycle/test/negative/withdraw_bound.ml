(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: withdrawing the intent of an offer whose session was created and bound.
   Withdrawing is for an intent whose creation was refused; a bound session exists. *)
module R = Respawn_snapshot

module Store = struct
  type t = string option ref

  let with_lock _ f = f ()
  let read t = match !t with None -> `Missing | Some s -> `Text s
  let write_best_effort _ _ = false
  let write_required _ _ = Error "read-only"
end

module S = R.Make (Store)

let withdraw file entry =
  match R.Restore.classify entry with
  | R.Restore.Bound offer -> S.withdraw_restoring file offer
  | _ -> Error `No_such_offer
