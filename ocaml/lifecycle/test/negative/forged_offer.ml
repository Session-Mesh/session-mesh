(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: an offer forged from an entry without classifying its marker. *)
module R = Respawn_snapshot

let begin_any state (entry : R.entry) nonce = R.Restore.begin_ state entry nonce
