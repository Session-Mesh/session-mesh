(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must compile: the same modules used as intended, so a failure above is the type error. *)
let current = Board_ids.Revision.zero
let next = Board_ids.Revision.advance (Board_ids.Revision.Expected.of_revision current) ~current
let empty = Board_document.empty
let written (w : Board_store.Write.t) = Board_store.Write.state w
