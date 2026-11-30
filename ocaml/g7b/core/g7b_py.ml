(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = Yojson.Safe.t

exception Crash of string

let number = function
  | `Bool b -> Some (if b then 1. else 0.)
  | `Int i -> Some (float_of_int i)
  | `Float f -> Some f
  | `Intlit s -> float_of_string_opt s
  | `Null | `String _ | `List _ | `Assoc _ -> None

let last_binding k l =
  List.fold_left (fun acc (key, v) -> if String.equal key k then Some v else acc) None l

let keys l = List.sort_uniq String.compare (List.map fst l)

let rec eq (a : t) (b : t) =
  match (a, b) with
  | `Null, `Null -> true
  | `String x, `String y -> String.equal x y
  | `Intlit x, `Intlit y -> String.equal x y
  | (`Bool _ | `Int _ | `Float _ | `Intlit _), (`Bool _ | `Int _ | `Float _ | `Intlit _) -> (
      match (a, b) with
      | `Int x, `Int y -> x = y
      | _ -> (
          match (number a, number b) with
          | Some x, Some y -> Float.equal x y && not (Float.is_nan x)
          | (None | Some _), _ -> false))
  | `List xs, `List ys -> List.length xs = List.length ys && List.for_all2 eq xs ys
  | `Assoc xs, `Assoc ys ->
      let kx = keys xs and ky = keys ys in
      List.equal String.equal kx ky
      && List.for_all
           (fun k ->
             match (last_binding k xs, last_binding k ys) with
             | Some x, Some y -> eq x y
             | (None | Some _), _ -> false)
           kx
  | ( (`Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `List _ | `Assoc _),
      _ ) ->
      false

let get (d : t) k =
  match d with
  | `Assoc l -> last_binding k l
  | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `List _ ->
      raise (Crash "AttributeError: object has no attribute 'get'")

let get_or_null d k = match get d k with Some v -> v | None -> `Null

let item d k =
  match d with
  | `Assoc l -> ( match last_binding k l with Some v -> v | None -> raise (Crash ("KeyError: " ^ k)))
  | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `List _ ->
      raise (Crash "TypeError: object is not subscriptable")

let is_dict = function
  | `Assoc _ -> true
  | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `List _ -> false

let is_list = function
  | `List _ -> true
  | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `Assoc _ -> false

let truthy = function
  | `Null -> false
  | `Bool b -> b
  | `Int i -> i <> 0
  | `Float f -> f <> 0.
  | `Intlit _ -> true
  | `String s -> s <> ""
  | `List l -> l <> []
  | `Assoc l -> l <> []
  
let is_true = function
  | `Bool true -> true
  | `Bool false | `Null | `String _ | `Intlit _ | `Int _ | `Float _ | `List _ | `Assoc _ ->
      false

let is_false = function
  | `Bool false -> true
  | `Bool true | `Null | `String _ | `Intlit _ | `Int _ | `Float _ | `List _ | `Assoc _ ->
      false

let finite_number = function
  | `Int _ | `Intlit _ -> true
  | `Float f -> Float.is_finite f
  | `Bool _ | `Null | `String _ | `List _ | `Assoc _ -> false

let exact_ack (reply : t) value =
  match reply with
  | `Assoc l -> (
      List.equal String.equal (keys l) [ "ok" ]
      && match last_binding "ok" l with Some (`Bool b) -> Bool.equal b value | Some _ | None -> false)
  | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `List _ -> false

let ok_true reply = eq reply (`Assoc [ ("ok", `Bool true) ])

let list_items = function
  | `List l -> l
  | `Assoc l -> List.map (fun (k, _) -> `String k) l
  | `String s -> List.init (String.length s) (fun i -> `String (String.make 1 s.[i]))
  | `Null | `Intlit _ | `Bool _ | `Int _ | `Float _ ->
      raise (Crash "TypeError: object is not iterable")

let string_opt = function Some (`String s) -> Some s | Some _ | None -> None

let meta item =
  match get item "meta" with Some v when truthy v -> v | Some _ | None -> `Assoc []

let assoc l : t = `Assoc l

let safe_char c =
  match c with
  | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '_' | '@' | '%' | '+' | '=' | ':' | ',' | '.' | '/' | '-' -> true
  | _ -> false

let shlex_quote s =
  if s = "" then "''"
  else if String.for_all safe_char s then s
  else
    let b = Buffer.create (String.length s + 8) in
    Buffer.add_char b '\'';
    String.iter (fun c -> if c = '\'' then Buffer.add_string b "'\"'\"'" else Buffer.add_char b c) s;
    Buffer.add_char b '\'';
    Buffer.contents b

let shlex_join words = String.concat " " (List.map shlex_quote words)

(* Python's [repr] of a float: the shortest digits that read back, in fixed
   notation for exponents in [-4, 16), else [d.ddde+XX]. *)
let float_repr x =
  if Float.is_nan x then "nan"
  else if Float.is_integer x && Float.abs x < 1e16 then Printf.sprintf "%.1f" x
  else if Float.is_finite x |> not then if x > 0. then "inf" else "-inf"
  else
    let rec shortest p =
      let s = Printf.sprintf "%.*e" (p - 1) x in
      if p >= 17 || Float.equal (float_of_string s) x then s else shortest (p + 1)
    in
    let s = shortest 1 in
    let neg = s.[0] = '-' in
    let s = if neg then String.sub s 1 (String.length s - 1) else s in
    let epos = String.index s 'e' in
    let mant = String.sub s 0 epos and exp = int_of_string (String.sub s (epos + 1) (String.length s - epos - 1)) in
    let digits = String.concat "" (String.split_on_char '.' mant) in
    let nd = String.length digits in
    let body =
      if exp >= -4 && exp < 16 then
        if exp < 0 then "0." ^ String.make (-exp - 1) '0' ^ digits
        else if exp + 1 >= nd then digits ^ String.make (exp + 1 - nd) '0' ^ ".0"
        else String.sub digits 0 (exp + 1) ^ "." ^ String.sub digits (exp + 1) (nd - exp - 1)
      else
        let m = if nd = 1 then digits else String.sub digits 0 1 ^ "." ^ String.sub digits 1 (nd - 1) in
        Printf.sprintf "%se%c%02d" m (if exp < 0 then '-' else '+') (abs exp)
    in
    (if neg then "-" else "") ^ body

let to_str = function
  | `Int i -> string_of_int i
  | `Intlit s -> s
  | `Float f -> float_repr f
  | `Bool b -> if b then "True" else "False"
  | `Null -> "None"
  | `String s -> s
  | (`List _ | `Assoc _) as j -> Yojson.Safe.to_string j
