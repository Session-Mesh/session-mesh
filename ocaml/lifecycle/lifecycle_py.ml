(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

(* json.loads has no length bound: neither has this reader, so that a file the
   writer produced is never read back as empty. *)
let limits = { Mesh_jsonl_value.max_bytes = max_int; max_depth = 4096; invalid_utf8 = Reject }

let decode text =
  match Mesh_jsonl_value.decode limits text with Ok v -> Some v | Error _ -> None

(* Python numbers: a JSON integer that does not fit an OCaml int is a big int,
   kept as its decimal text. Python compares an int and a float by their exact
   values, never by rounding the int to a float. *)
type num = I of int | F of float | Big of string | Not_num

let num : json -> num = function
  | `Int i -> I i
  | `Float f -> F f
  | `Bool b -> I (if b then 1 else 0)
  | `Intlit s -> Big s
  | _ -> Not_num

let sign_of c = if c < 0 then -1 else if c > 0 then 1 else 0

(* Exact order of two decimal integer texts ("-" sign, no leading zero). *)
let dec_compare a b =
  let neg s = String.length s > 0 && s.[0] = '-' in
  let mag s = if neg s then String.sub s 1 (String.length s - 1) else s in
  let mag_compare x y =
    let c = Int.compare (String.length x) (String.length y) in
    if c <> 0 then c else sign_of (String.compare x y)
  in
  match (neg a, neg b) with
  | true, false -> -1
  | false, true -> 1
  | false, false -> mag_compare (mag a) (mag b)
  | true, true -> mag_compare (mag b) (mag a)

(* The sign of the fractional part of [y] against its truncation [t]. *)
let frac_order y t =
  let f = y -. t in
  if f > 0. then -1 else if f < 0. then 1 else 0

(* Exact order of the integer [x] and the finite or infinite float [y]. *)
let int_float x y =
  if y >= 0x1p62 then -1
  else if y < -0x1p62 then 1
  else
    let t = Float.trunc y in
    let c = Int.compare x (Float.to_int t) in
    if c <> 0 then sign_of c else frac_order y t

let float_text t = match Printf.sprintf "%.0f" t with "-0" -> "0" | s -> s

let big_float s y =
  if y = Float.infinity then -1
  else if y = Float.neg_infinity then 1
  else
    let t = Float.trunc y in
    let c = dec_compare s (float_text t) in
    if c <> 0 then c else frac_order y t

let num_compare a b =
  match (a, b) with
  | Not_num, _ | _, Not_num -> None
  | F x, _ when Float.is_nan x -> None
  | _, F y when Float.is_nan y -> None
  | I x, I y -> Some (sign_of (Int.compare x y))
  | F x, F y -> Some (if x < y then -1 else if x > y then 1 else 0)
  | I x, F y -> Some (int_float x y)
  | F x, I y -> Some (-int_float y x)
  | Big x, Big y -> Some (dec_compare x y)
  | Big x, I y -> Some (dec_compare x (string_of_int y))
  | I x, Big y -> Some (dec_compare (string_of_int x) y)
  | Big x, F y -> Some (big_float x y)
  | F x, Big y -> Some (-big_float y x)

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
  | x, y -> num_compare x y = Some 0

let to_float (j : json) =
  match j with
  | `Int i -> Float.of_int i
  | `Float f -> f
  | `Intlit s -> ( try float_of_string s with _ -> Float.nan)
  | _ -> Float.nan

let py_compare a b = num_compare (num a) (num b)

let compare_num a b =
  match py_compare a b with Some c -> c | None -> Float.compare (to_float a) (to_float b)

let gt a b = py_compare a b = Some 1

(* math.isfinite(int) converts the int to a float: OverflowError (refused)
   when it rounds beyond the largest float, as float_of_string's infinity. *)
let is_number : json -> bool = function
  | `Int _ -> true
  | `Float f -> Float.is_finite f
  | `Intlit s -> ( try Float.is_finite (float_of_string s) with _ -> false)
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
