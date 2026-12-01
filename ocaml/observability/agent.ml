(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = Claude | Codex

let of_string = function "claude" -> Some Claude | "codex" -> Some Codex | _ -> None
let to_string = function Claude -> "claude" | Codex -> "codex"
let of_json : Yojson.Safe.t -> t option = function `String s -> of_string s | _ -> None
let equal (a : t) (b : t) = a = b
