(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: a process identity that was not read from procfs. *)
module A = Account_context

let forged : A.binding = { A.pid = 1; process_start = "1" }
