(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: a document stamped with a revision that did not come from [advance]. *)
let forged d = Board_document.with_revision d (Option.get (Board_ids.Revision.of_int 5))
