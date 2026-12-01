(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = int

let of_int i = if i > 0 then Some i else None
let of_json : Yojson.Safe.t -> t option = function `Int i -> of_int i | _ -> None
let to_int i = i
let equal = Int.equal
