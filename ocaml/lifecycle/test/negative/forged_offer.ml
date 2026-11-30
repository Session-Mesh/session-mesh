(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: an offer forged from an entry without classifying its marker. *)
module R = Respawn_snapshot

module Store = struct
  type t = string option ref

  let with_lock _ f = f ()
  let read t = match !t with None -> `Missing | Some s -> `Text s
  let write_best_effort _ _ = false
  let write_required _ _ = Error "read-only"
end

module S = R.Make (Store)

let begin_any file (entry : R.entry) nonce = S.begin_restoring file entry nonce
