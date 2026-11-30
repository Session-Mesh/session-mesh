(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

let limits =
  { Mesh_jsonl_value.max_bytes = 64 * 1024 * 1024; max_depth = 4096; invalid_utf8 = Reject }

let decode text =
  match Mesh_jsonl_value.decode limits text with Ok v -> Some v | Error _ -> None

(* Python numbers: a JSON integer that does not fit an OCaml int is a big int. *)
type num = I of int | F of float | Big of string | Not_num

let num : json -> num = function
  | `Int i -> I i
  | `Float f -> F f
  | `Bool b -> I (if b then 1 else 0)
  | `Intlit s -> Big s
  | _ -> Not_num

let num_equal a b =
  match (a, b) with
  | I x, I y -> x = y
  | F x, F y -> Float.equal x y && not (Float.is_nan x)
  | I x, F y | F y, I x -> Float.is_integer y && Float.of_int x = y && Float.abs y < 0x1p62
  | Big x, Big y -> String.equal x y
  | Big _, (I _ | F _) | (I _ | F _), Big _ -> false
  | Not_num, _ | _, Not_num -> false

let rec equal (a : json) (b : json) =
  match (num a, num b) with
  | Not_num, Not_num -> (
      match (a, b) with
      | `Null, `Null -> true
      | `String x, `String y -> String.equal x y
      | `List xs, `List ys -> List.length xs = List.length ys && List.for_all2 equal xs ys
      | `Assoc xs, `Assoc ys ->
          List.length xs = List.length ys
          && List.for_all
               (fun (k, v) -> match List.assoc_opt k ys with Some w -> equal v w | None -> false)
               xs
      | _ -> false)
  | x, y -> num_equal x y

let to_float (j : json) =
  match j with
  | `Int i -> Float.of_int i
  | `Float f -> f
  | `Intlit s -> ( try float_of_string s with _ -> Float.nan)
  | _ -> Float.nan

let compare_num a b =
  match (a, b) with
  | `Int x, `Int y -> Int.compare x y
  | _ -> Float.compare (to_float a) (to_float b)

let is_number : json -> bool = function
  | `Int _ -> true
  | `Float f -> Float.is_finite f
  | _ -> false

let is_plain_number : json -> bool = function `Int _ | `Float _ | `Intlit _ -> true | _ -> false
let is_int : json -> bool = function `Int _ -> true | _ -> false

let get (j : json) key =
  match j with
  | `Assoc pairs -> ( match List.assoc_opt key pairs with Some v -> v | None -> `Null)
  | _ -> `Null

let mem (j : json) key = match j with `Assoc pairs -> List.mem_assoc key pairs | _ -> false

let truthy : json -> bool = function
  | `Null -> false
  | `Bool b -> b
  | `Int i -> i <> 0
  | `Intlit _ -> true
  | `Float f -> f <> 0.
  | `String s -> s <> ""
  | `List l -> l <> []
  | `Assoc l -> l <> []

let float_repr f =
  if Float.is_nan f then "nan"
  else if f = Float.infinity then "inf"
  else if f = Float.neg_infinity then "-inf"
  else Yojson.Safe.to_string (`Float f)

let rec repr : json -> string = function
  | `String s -> Mesh_python_text.repr s
  | j -> str j

and str : json -> string = function
  | `Null -> "None"
  | `Bool true -> "True"
  | `Bool false -> "False"
  | `Int i -> string_of_int i
  | `Intlit s -> s
  | `Float f -> float_repr f
  | `String s -> s
  | `List l -> "[" ^ String.concat ", " (List.map repr l) ^ "]"
  | `Assoc l ->
      "{" ^ String.concat ", " (List.map (fun (k, v) -> Mesh_python_text.repr k ^ ": " ^ repr v) l) ^ "}"

let code_points s =
  Uutf.String.fold_utf_8 (fun n _ _ -> n + 1) 0 s

let fullmatch_class ok ~min ~max s =
  let n = String.length s in
  n >= min && n <= max && String.for_all ok s

let is_hex64 s =
  fullmatch_class (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) ~min:64 ~max:64 s
