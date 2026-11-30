(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


type json = Yojson.Safe.t

let is_space u =
  match u with
  | 0x09 | 0x0a | 0x0b | 0x0c | 0x0d | 0x1c | 0x1d | 0x1e | 0x1f | 0x20 | 0x85 | 0xa0 | 0x1680 | 0x2028 | 0x2029
  | 0x202f | 0x205f | 0x3000 ->
      true
  | u -> u >= 0x2000 && u <= 0x200a

(* The code points of a UTF-8 string with their byte offsets (an invalid byte
   counts as one code point of its own value, never a space). *)
let decode s =
  let rec go i acc =
    if i >= String.length s then List.rev acc
    else
      let d = String.get_utf_8_uchar s i in
      let n = Uchar.utf_decode_length d in
      let u = if Uchar.utf_decode_is_valid d then Uchar.to_int (Uchar.utf_decode_uchar d) else Char.code s.[i] in
      go (i + n) ((i, n, u) :: acc)
  in
  go 0 []

let strip s =
  let cps = Array.of_list (decode s) in
  let n = Array.length cps in
  let a = ref 0 and b = ref (n - 1) in
  while !a < n && (let _, _, u = cps.(!a) in is_space u) do incr a done;
  while !b >= !a && (let _, _, u = cps.(!b) in is_space u) do decr b done;
  if !a > !b then ""
  else
    let i, _, _ = cps.(!a) and j, l, _ = cps.(!b) in
    String.sub s i (j + l - i)

(* Python 3.12's character database is Unicode 15.0 (unicodedata.unidata_version):
   a code point assigned later is unassigned (Cn) there. *)
let assigned_in_python u =
  Uchar.is_valid u
  &&
  match Uucp.Age.age (Uchar.of_int u) with
  | `Version (major, minor) -> major < 15 || (major = 15 && minor = 0)
  | `Unassigned -> false

(* [str.isprintable] of one character: false for the categories Cc, Cf, Cs,
   Co, Cn, Zl, Zp and Zs, the space excepted. *)
let printable u =
  u = 0x20
  || assigned_in_python u
     &&
     match Uucp.Gc.general_category (Uchar.of_int u) with
     | `Cc | `Cf | `Cs | `Co | `Cn | `Zl | `Zp | `Zs -> false
     | `Ll | `Lm | `Lo | `Lt | `Lu | `Mc | `Me | `Mn | `Nd | `Nl | `No | `Pc | `Pd | `Pe | `Pf | `Pi | `Po
     | `Ps | `Sc | `Sk | `Sm | `So ->
         true

let is_printable s = String.is_valid_utf_8 s && List.for_all (fun (_, _, u) -> printable u) (decode s)

(* The decimal value of a character (Unicode category Nd), as [int()] reads it. *)
let decimal u =
  if u >= 0x30 && u <= 0x39 then Some (u - 0x30)
  else if u < 0x80 || not (assigned_in_python u) then None
  else
    match (Uucp.Num.numeric_type (Uchar.of_int u), Uucp.Num.numeric_value (Uchar.of_int u)) with
    | `De, `Nums [ `Num n ] -> Some (Int64.to_int n)
    | (`De | `Di | `None | `Nu), (`NaN | `Nums _) -> None

let repr_string s =
  let quote = if String.contains s '\'' && not (String.contains s '"') then '"' else '\'' in
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b quote;
  List.iter
    (fun (i, n, u) ->
      if u = Char.code quote || u = 0x5c then (
        Buffer.add_char b '\\';
        Buffer.add_char b (Char.chr u))
      else if u = 0x09 then Buffer.add_string b "\\t"
      else if u = 0x0a then Buffer.add_string b "\\n"
      else if u = 0x0d then Buffer.add_string b "\\r"
      else if printable u then Buffer.add_string b (String.sub s i n)
      else if u <= 0xff then Buffer.add_string b (Printf.sprintf "\\x%02x" u)
      else if u <= 0xffff then Buffer.add_string b (Printf.sprintf "\\u%04x" u)
      else Buffer.add_string b (Printf.sprintf "\\U%08x" u))
    (decode s);
  Buffer.add_char b quote;
  Buffer.contents b

let rec repr (v : json) =
  match v with
  | `String s -> repr_string s
  | `List l -> "[" ^ String.concat ", " (List.map repr l) ^ "]"
  | `Assoc l -> "{" ^ String.concat ", " (List.map (fun (k, v) -> repr_string k ^ ": " ^ repr v) l) ^ "}"
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ -> G7b_py.to_str v

let str = function `String s -> s | v -> repr v

let path_name p =
  match List.rev (List.filter (fun c -> c <> "" && c <> ".") (String.split_on_char '/' p)) with
  | last :: _ -> last
  | [] -> ""

(* [int(s)] first maps every Unicode whitespace to a space and every decimal
   digit to its ASCII digit; any other non-ASCII character is refused. *)
let ascii_decimal s =
  let b = Buffer.create (String.length s) in
  let ok =
    List.for_all
      (fun (i, n, u) ->
        if is_space u then (Buffer.add_char b ' '; true)
        else
          match decimal u with
          | Some d -> Buffer.add_char b (Char.chr (0x30 + d)); true
          | None -> if u < 0x80 && n = 1 then (Buffer.add_char b s.[i]; true) else false)
      (decode s)
  in
  if ok then Some (Buffer.contents b) else None

let ascii_int_of_string s =
  let s = strip s in
  let n = String.length s in
  let start = if n > 0 && (s.[0] = '+' || s.[0] = '-') then 1 else 0 in
  let body = String.sub s start (n - start) in
  let ok =
    body <> ""
    && body.[0] <> '_'
    && body.[String.length body - 1] <> '_'
    && String.for_all (fun c -> (c >= '0' && c <= '9') || c = '_') body
    &&
    let rec no_double i = i + 1 >= String.length body || not (body.[i] = '_' && body.[i + 1] = '_') && no_double (i + 1) in
    no_double 0
  in
  if not ok then None
  else
    let digits = String.concat "" (String.split_on_char '_' body) in
    let digits =
      let k = ref 0 in
      while !k < String.length digits - 1 && digits.[!k] = '0' do incr k done;
      String.sub digits !k (String.length digits - !k)
    in
    let text = (if start = 1 && s.[0] = '-' && digits <> "0" then "-" else "") ^ digits in
    match int_of_string_opt text with Some i -> Some (`Int i) | None -> Some (`Intlit text)

let int_of_string s = Option.bind (ascii_decimal s) ascii_int_of_string

let ascii_string s =
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b '"';
  List.iter
    (fun (_, _, u) ->
      match u with
      | 0x22 -> Buffer.add_string b "\\\""
      | 0x5c -> Buffer.add_string b "\\\\"
      | 0x0a -> Buffer.add_string b "\\n"
      | 0x0d -> Buffer.add_string b "\\r"
      | 0x09 -> Buffer.add_string b "\\t"
      | 0x08 -> Buffer.add_string b "\\b"
      | 0x0c -> Buffer.add_string b "\\f"
      | u when u >= 0x20 && u <= 0x7e -> Buffer.add_char b (Char.chr u)
      | u when u <= 0xffff -> Buffer.add_string b (Printf.sprintf "\\u%04x" u)
      | u ->
          let v = u - 0x10000 in
          Buffer.add_string b (Printf.sprintf "\\u%04x\\u%04x" (0xd800 lor (v lsr 10)) (0xdc00 lor (v land 0x3ff))))
    (decode s);
  Buffer.add_char b '"';
  Buffer.contents b

let rec dumps_sorted_ascii (v : json) =
  match v with
  | `Null -> "null"
  | `Bool true -> "true"
  | `Bool false -> "false"
  | `Int i -> string_of_int i
  | `Intlit s -> s
  | `Float f when Float.is_nan f -> "NaN"
  | `Float f when f = Float.infinity -> "Infinity"
  | `Float f when f = Float.neg_infinity -> "-Infinity"
  | `Float _ -> G7b_py.to_str v
  | `String s -> ascii_string s
  | `List l -> "[" ^ String.concat "," (List.map dumps_sorted_ascii l) ^ "]"
  | `Assoc l ->
      let l = List.stable_sort (fun (a, _) (b, _) -> String.compare a b) l in
      "{" ^ String.concat "," (List.map (fun (k, v) -> ascii_string k ^ ":" ^ dumps_sorted_ascii v) l) ^ "}"
