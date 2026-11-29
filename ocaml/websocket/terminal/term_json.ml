(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_bytes = 256 * 1024
let max_depth = 32

(* Before Yojson (which accepts comments and has no depth bound): nesting
   depth, no '/' outside strings, no raw control character inside one. *)
let prescan s =
  let n = String.length s in
  let rec go i depth in_string escaped =
    if i = n then not in_string
    else
      let c = s.[i] in
      if in_string then
        if escaped then go (i + 1) depth true false
        else if c = '\\' then go (i + 1) depth true true
        else if c = '"' then go (i + 1) depth false false
        else if Char.code c < 0x20 then false
        else go (i + 1) depth true false
      else
        match c with
        | '"' -> go (i + 1) depth true false
        | '[' | '{' -> depth < max_depth && go (i + 1) (depth + 1) false false
        | ']' | '}' -> go (i + 1) (depth - 1) false false
        | '/' -> false
        | _ -> go (i + 1) depth false false
  in
  go 0 0 false false

let rec strict (v : Yojson.Safe.t) =
  match v with
  | `Null | `Bool _ | `Int _ | `String _ -> true
  | `Float f -> Float.is_finite f
  | `Intlit _ -> false
  | `List l -> List.for_all strict l
  | `Assoc fields ->
      let keys = List.map fst fields in
      List.length (List.sort_uniq String.compare keys) = List.length keys
      && List.for_all (fun (_, v) -> strict v) fields

let decode s =
  if String.length s > max_bytes || not (String.is_valid_utf_8 s) then
    Error `Invalid
  else if not (prescan s) then Error `Invalid
  else
    match Yojson.Safe.from_string s with
    | v -> if strict v then Ok v else Error `Invalid
    | exception Yojson.Json_error _ -> Error `Invalid

let exact_fields keys (v : Yojson.Safe.t) =
  match v with
  | `Assoc fields
    when List.length fields = List.length keys
         && List.for_all (fun k -> List.mem_assoc k fields) keys ->
      Some (fun k -> List.assoc k fields)
  | `Assoc _ | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _
  | `List _ ->
      None

let number_equal (v : Yojson.Safe.t) f =
  match v with
  | `Int i ->
      (* exact, as Python compares an int and a float *)
      Float.is_integer f && Float.abs f < 0x1p62 && Float.to_int f = i
  | `Float g -> g = f
  | `Null | `Bool _ | `Intlit _ | `String _ | `Assoc _ | `List _ -> false

let to_string v = Yojson.Safe.to_string v
