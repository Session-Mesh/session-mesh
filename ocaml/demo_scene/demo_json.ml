(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let float_repr f =
  if f = 0. then if 1. /. f < 0. then "-0.0" else "0.0"
  else if Float.is_nan f then "NaN"
  else if f = Float.infinity then "Infinity"
  else if f = Float.neg_infinity then "-Infinity"
  else
    let rec shortest p =
      let s = Printf.sprintf "%.*e" p f in
      if p >= 16 || float_of_string s = f then s else shortest (p + 1)
    in
    let s = shortest 0 in
    let negative = s.[0] = '-' in
    let s = if negative then String.sub s 1 (String.length s - 1) else s in
    let e_at = String.index s 'e' in
    let mantissa = String.sub s 0 e_at in
    let exponent = int_of_string (String.sub s (e_at + 1) (String.length s - e_at - 1)) in
    let digits = String.concat "" (String.split_on_char '.' mantissa) in
    let n = String.length digits in
    let decpt = exponent + 1 in
    let body =
      if decpt > 16 || decpt <= -4 then
        let rest = if n > 1 then "." ^ String.sub digits 1 (n - 1) else "" in
        Printf.sprintf "%c%se%c%02d" digits.[0] rest (if exponent < 0 then '-' else '+') (abs exponent)
      else if decpt <= 0 then "0." ^ String.make (-decpt) '0' ^ digits
      else if decpt >= n then digits ^ String.make (decpt - n) '0' ^ ".0"
      else String.sub digits 0 decpt ^ "." ^ String.sub digits decpt (n - decpt)
    in
    if negative then "-" ^ body else body

let add_string ~ascii buf s =
  Buffer.add_char buf '"';
  let i = ref 0 in
  let n = String.length s in
  while !i < n do
    let d = String.get_utf_8_uchar s !i in
    let len = Uchar.utf_decode_length d in
    let u = Uchar.utf_decode_uchar d in
    let c = Uchar.to_int u in
    (match c with
    | 0x22 -> Buffer.add_string buf "\\\""
    | 0x5c -> Buffer.add_string buf "\\\\"
    | 0x0a -> Buffer.add_string buf "\\n"
    | 0x0d -> Buffer.add_string buf "\\r"
    | 0x09 -> Buffer.add_string buf "\\t"
    | 0x08 -> Buffer.add_string buf "\\b"
    | 0x0c -> Buffer.add_string buf "\\f"
    | c when c < 0x20 -> Buffer.add_string buf (Printf.sprintf "\\u%04x" c)
    | 0x7f when ascii -> Buffer.add_string buf "\\u007f"
    | c when c < 0x80 -> Buffer.add_char buf (Char.chr c)
    | _ when not ascii -> Buffer.add_string buf (String.sub s !i len)
    | c when c < 0x10000 -> Buffer.add_string buf (Printf.sprintf "\\u%04x" c)
    | c ->
        let c = c - 0x10000 in
        Buffer.add_string buf (Printf.sprintf "\\u%04x\\u%04x" (0xd800 lor (c lsr 10)) (0xdc00 lor (c land 0x3ff))));
    i := !i + len
  done;
  Buffer.add_char buf '"'

let rec add ~ascii buf (j : Yojson.Safe.t) =
  match j with
  | `Null -> Buffer.add_string buf "null"
  | `Bool true -> Buffer.add_string buf "true"
  | `Bool false -> Buffer.add_string buf "false"
  | `Int i -> Buffer.add_string buf (string_of_int i)
  | `Intlit s -> Buffer.add_string buf s
  | `Float f -> Buffer.add_string buf (float_repr f)
  | `String s -> add_string ~ascii buf s
  | `List l ->
      Buffer.add_char buf '[';
      List.iteri (fun i x -> if i > 0 then Buffer.add_char buf ','; add ~ascii buf x) l;
      Buffer.add_char buf ']'
  | `Assoc l ->
      Buffer.add_char buf '{';
      List.iteri
        (fun i (k, x) ->
          if i > 0 then Buffer.add_char buf ',';
          add_string ~ascii buf k;
          Buffer.add_char buf ':';
          add ~ascii buf x)
        l;
      Buffer.add_char buf '}'

let to_string ~ascii j =
  let buf = Buffer.create 256 in
  add ~ascii buf j;
  Buffer.contents buf

let strip_bom s = if String.length s >= 3 && String.sub s 0 3 = "\xef\xbb\xbf" then String.sub s 3 (String.length s - 3) else s
