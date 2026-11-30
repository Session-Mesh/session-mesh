(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: witnessing departures from a host that did not answer. Absence has no
   authority over the baseline or the ledger. *)
module M = Management_ledger

let witness state = M.Witness.observe state ~disk:[] M.Unavailable ~recovery:(`List []) ~now:0.
