(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let number = function
  | `Int i -> Some (float_of_int i)
  | `Intlit s -> float_of_string_opt s
  | `Float f -> Some f
  | _ -> None

let exact_object keys = function
  | `Assoc l when List.length l = List.length keys && List.for_all (fun k -> List.mem_assoc k l) keys ->
      Some (fun k -> List.assoc k l)
  | _ -> None
