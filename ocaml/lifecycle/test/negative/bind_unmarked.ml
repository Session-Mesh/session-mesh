(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: a birth date bound to an offer that has no restore intent. The session of
   an unmarked offer was never created by a durable intent, so nothing identifies it. *)
module R = Respawn_snapshot

module Store = struct
  type t = string option ref

  let with_lock _ f = f ()
  let read t = match !t with None -> `Missing | Some s -> `Text s
  let write_best_effort _ _ = false
  let write_required _ _ = Error "read-only"
end

module S = R.Make (Store)

let bind file entry ~created =
  match R.Restore.classify entry with
  | R.Restore.Unmarked offer -> S.bind_restoring file offer ~created
  | _ -> Error `No_such_offer
