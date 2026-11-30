(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

exception Shape

let to_float : json -> float option = function
  | `Int i -> Some (float_of_int i)
  | `Intlit s -> float_of_string_opt s
  | `Float f -> Some f
  | `Bool b -> Some (if b then 1. else 0.)
  | _ -> None

(* Python compares an int and a float by their exact values: an integer is
   never rounded to a double first. *)
let exact_decimal : json -> string option = function
  | `Int i -> Some (string_of_int i)
  | `Intlit s -> Some s
  | `Bool b -> Some (if b then "1" else "0")
  | _ -> None

let float_decimal f =
  if Float.is_integer f then
    match Printf.sprintf "%.0f" f with "-0" -> Some "0" | s -> Some s
  else None

let number_equal (a : json) (b : json) =
  match (a, b) with
  | `Float x, `Float y -> x = y
  | `Float f, other | other, `Float f -> (
      match (float_decimal f, exact_decimal other) with
      | Some x, Some y -> String.equal x y
      | _ -> false)
  | _ -> (
      match (exact_decimal a, exact_decimal b) with
      | Some x, Some y -> String.equal x y
      | _ -> false)

(* Order of two numbers by exact value (a tie of doubles is broken by the
   decimal expansions, so large integers are not rounded together). *)
let compare_numbers (a : json) (b : json) ~(approx : float * float) =
  match Float.compare (fst approx) (snd approx) with
  | 0 -> (
      let decimal = function `Float f -> float_decimal f | v -> exact_decimal v in
      match (decimal a, decimal b) with
      | Some x, Some y ->
          let negative s = s <> "" && s.[0] = '-' in
          let magnitude s = if negative s then String.sub s 1 (String.length s - 1) else s in
          let by_magnitude x y =
            match Int.compare (String.length x) (String.length y) with 0 -> String.compare x y | c -> c
          in
          (match (negative x, negative y) with
          | false, true -> 1
          | true, false -> -1
          | false, false -> by_magnitude x y
          | true, true -> by_magnitude (magnitude y) (magnitude x))
      | _ -> 0)
  | c -> c

let rec equal (a : json) (b : json) =
  match (a, b) with
  | `Null, `Null -> true
  | `String x, `String y -> String.equal x y
  | (`Int _ | `Intlit _ | `Float _ | `Bool _), (`Int _ | `Intlit _ | `Float _ | `Bool _) -> number_equal a b
  | `List xs, `List ys -> List.length xs = List.length ys && List.for_all2 equal xs ys
  | `Assoc xs, `Assoc ys ->
      List.length xs = List.length ys
      && List.for_all
           (fun (key, value) ->
             match List.assoc_opt key ys with Some other -> equal value other | None -> false)
           xs
  | _ -> false

let is_one v = equal v (`Int 1)

let truthy : json -> bool = function
  | `Null -> false
  | `Bool b -> b
  | `Int i -> i <> 0
  | `Intlit _ -> true
  | `Float f -> f <> 0.
  | `String s -> s <> ""
  | `List l -> l <> []
  | `Assoc l -> l <> []

let get v key =
  match v with `Assoc fields -> List.assoc_opt key fields | _ -> raise Shape

let get_or_null v key = Option.value (get v key) ~default:`Null
let get_obj_default v key = Option.value (get v key) ~default:(`Assoc [])
let is_object = function `Assoc _ -> true | _ -> false
let is_string = function `String _ -> true | _ -> false
let string_member v key = match get v key with Some (`String s) -> Some s | _ -> None

let iterate : json -> json list = function
  | `List items -> items
  | `Assoc [] | `String "" -> []
  | _ -> raise Shape

let has_key v key = Option.is_some (get v key)

let is_continuation c = Char.code c land 0xC0 = 0x80

let code_points s =
  let n = ref 0 in
  String.iter (fun c -> if not (is_continuation c) then incr n) s;
  !n

let take_code_points n s =
  let len = String.length s in
  let rec go i seen =
    if i >= len then len
    else if is_continuation s.[i] then go (i + 1) seen
    else if seen = n then i
    else go (i + 1) (seen + 1)
  in
  if n <= 0 then "" else String.sub s 0 (go 0 0)

let is_ascii_set set ~min ~max s =
  let n = String.length s in
  n >= min && n <= max && String.for_all set s

let wire_string s =
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b '"';
  String.iter
    (function
      | '"' -> Buffer.add_string b "\\\""
      | '\\' -> Buffer.add_string b "\\\\"
      | '\b' -> Buffer.add_string b "\\b"
      | '\012' -> Buffer.add_string b "\\f"
      | '\n' -> Buffer.add_string b "\\n"
      | '\r' -> Buffer.add_string b "\\r"
      | '\t' -> Buffer.add_string b "\\t"
      | c when Char.code c < 0x20 -> Buffer.add_string b (Printf.sprintf "\\u%04x" (Char.code c))
      | c -> Buffer.add_char b c)
    s;
  Buffer.add_char b '"';
  Buffer.contents b

(* A number or a literal as json.dumps writes it: allow_nan is true by
   default, so the non-finite floats are NaN, Infinity and -Infinity (which
   Yojson refuses to write). *)
let scalar (v : json) =
  match v with
  | `Float f when Float.is_nan f -> "NaN"
  | `Float f when f = Float.infinity -> "Infinity"
  | `Float f when f = Float.neg_infinity -> "-Infinity"
  | other -> Yojson.Safe.to_string other

let rec wire_into b (v : json) =
  match v with
  | `String s -> Buffer.add_string b (wire_string s)
  | `List items ->
      Buffer.add_char b '[';
      List.iteri
        (fun i item ->
          if i > 0 then Buffer.add_char b ',';
          wire_into b item)
        items;
      Buffer.add_char b ']'
  | `Assoc fields ->
      Buffer.add_char b '{';
      List.iteri
        (fun i (key, value) ->
          if i > 0 then Buffer.add_char b ',';
          Buffer.add_string b (wire_string key);
          Buffer.add_char b ':';
          wire_into b value)
        fields;
      Buffer.add_char b '}'
  | other -> Buffer.add_string b (scalar other)

let wire v =
  let b = Buffer.create 256 in
  wire_into b v;
  Buffer.contents b

let ascii_string s =
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b '"';
  let n = String.length s in
  let i = ref 0 in
  let u16 code = Buffer.add_string b (Printf.sprintf "\\u%04x" code) in
  while !i < n do
    let d = String.get_utf_8_uchar s !i in
    let len = Uchar.utf_decode_length d and u = Uchar.to_int (Uchar.utf_decode_uchar d) in
    (match u with
    | 0x22 -> Buffer.add_string b "\\\""
    | 0x5c -> Buffer.add_string b "\\\\"
    | 0x0a -> Buffer.add_string b "\\n"
    | 0x0d -> Buffer.add_string b "\\r"
    | 0x09 -> Buffer.add_string b "\\t"
    | 0x08 -> Buffer.add_string b "\\b"
    | 0x0c -> Buffer.add_string b "\\f"
    | u when u < 0x20 || u = 0x7f -> u16 u
    | u when u < 0x80 -> Buffer.add_char b (Char.chr u)
    | u when u < 0x10000 -> u16 u
    | u ->
        let v = u - 0x10000 in
        u16 (0xd800 lor (v lsr 10));
        u16 (0xdc00 lor (v land 0x3ff)));
    i := !i + len
  done;
  Buffer.add_char b '"';
  Buffer.contents b

let rec dumps_into b (v : json) =
  match v with
  | `String s -> Buffer.add_string b (ascii_string s)
  | `List items ->
      Buffer.add_char b '[';
      List.iteri
        (fun i item ->
          if i > 0 then Buffer.add_string b ", ";
          dumps_into b item)
        items;
      Buffer.add_char b ']'
  | `Assoc fields ->
      Buffer.add_char b '{';
      List.iteri
        (fun i (key, value) ->
          if i > 0 then Buffer.add_string b ", ";
          Buffer.add_string b (ascii_string key);
          Buffer.add_string b ": ";
          dumps_into b value)
        fields;
      Buffer.add_char b '}'
  | other -> Buffer.add_string b (scalar other)

let dumps_default v =
  let b = Buffer.create 256 in
  dumps_into b v;
  Buffer.contents b

type decode_error = Too_large | Invalid

let limits max_bytes =
  { Mesh_jsonl_value.max_bytes; max_depth = 512; invalid_utf8 = Reject }

let lift = function
  | Ok v -> Ok v
  | Error Mesh_jsonl_value.Too_large -> Error Too_large
  | Error (Too_deep | Invalid _) -> Error Invalid

let decode_unique ~max_bytes text = lift (Mesh_jsonl_value.decode_no_duplicates (limits max_bytes) text)
let decode ~max_bytes text = lift (Mesh_jsonl_value.decode (limits max_bytes) text)
let contains_lone_surrogate text = Mesh_jsonl_value.replace_lone_surrogates text <> text
