(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A rebind needs the offer checked a second time under the locks. *)
let forged : G7b_rebind.Revalidated.t = { expected = `Null; entry = `Null; account = "work"; revision = `Null }
