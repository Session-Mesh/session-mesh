(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let truthy : Yojson.Safe.t -> bool = function
  | `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false
  | `Float f -> f <> 0.
  | `Bool true | `Int _ | `Intlit _ | `String _ | `List _ | `Assoc _ -> true

let str : Yojson.Safe.t -> string = function
  | `String s -> s
  | `Int n -> string_of_int n
  | `Intlit s -> s
  | `Float f -> Py_json.float_repr f
  | `Bool true -> "True"
  | `Bool false -> "False"
  | `Null -> "None"
  | (`List _ | `Assoc _) as v -> Yojson.Safe.to_string v
