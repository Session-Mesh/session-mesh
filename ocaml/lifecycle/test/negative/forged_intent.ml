(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: an intent obtained without the durable write. The pure transition is not
   part of the interface: only Make.begin_restoring, after a required write, gives an intent. *)
module R = Respawn_snapshot

let begin_in_memory state offer nonce = R.Restore.begin_ state offer nonce
