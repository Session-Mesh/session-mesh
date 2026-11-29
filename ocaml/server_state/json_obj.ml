(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = (string * Yojson.Safe.t) list
type error = Not_an_object | Duplicate_key of string

let of_yojson = function
  | `Assoc fields ->
      let rec check seen = function
        | [] -> Ok fields
        | (k, _) :: rest ->
            if List.mem k seen then Error (Duplicate_key k)
            else check (k :: seen) rest
      in
      check [] fields
  | _ -> Error Not_an_object

let find o k = List.assoc_opt k o
let mem o k = List.mem_assoc k o
let keys o = List.map fst o

let has_exactly o expected =
  List.length o = List.length expected
  && List.for_all (fun k -> mem o k) expected

let within o allowed = List.for_all (fun (k, _) -> List.mem k allowed) o
let to_yojson o = `Assoc o
