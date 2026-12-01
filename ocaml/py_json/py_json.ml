(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let float_repr f =
  if Float.is_nan f then "NaN"
  else if f = Float.infinity then "Infinity"
  else if f = Float.neg_infinity then "-Infinity"
  else if f = 0. then if 1. /. f < 0. then "-0.0" else "0.0"
  else
    (* shortest digits that read back, then Python's layout: fixed notation
       for decimal exponents -4 to 15, scientific otherwise *)
    let rec shortest p =
      let s = Printf.sprintf "%.*e" (p - 1) f in
      if p >= 17 || float_of_string s = f then s else shortest (p + 1)
    in
    let s = shortest 1 in
    let neg = s.[0] = '-' in
    let s = if neg then String.sub s 1 (String.length s - 1) else s in
    let e_at = String.index s 'e' in
    let mantissa = String.sub s 0 e_at in
    let exp = int_of_string (String.sub s (e_at + 1) (String.length s - e_at - 1)) in
    let digits = String.concat "" (String.split_on_char '.' mantissa) in
    let n = String.length digits in
    let body =
      if exp >= -4 && exp < 16 then
        if exp >= 0 then
          if n <= exp + 1 then digits ^ String.make (exp + 1 - n) '0' ^ ".0"
          else String.sub digits 0 (exp + 1) ^ "." ^ String.sub digits (exp + 1) (n - exp - 1)
        else "0." ^ String.make (-exp - 1) '0' ^ digits
      else
        let m = if n = 1 then digits else String.sub digits 0 1 ^ "." ^ String.sub digits 1 (n - 1) in
        Printf.sprintf "%se%c%02d" m (if exp < 0 then '-' else '+') (abs exp)
    in
    if neg then "-" ^ body else body

let add_string ~ensure_ascii buf s =
  Buffer.add_char buf '"';
  let escape u = Buffer.add_string buf (Printf.sprintf "\\u%04x" u) in
  let rec go d =
    match Uutf.decode d with
    | `End -> ()
    | `Await -> ()
    | `Malformed _ ->
        if ensure_ascii then escape 0xfffd else Buffer.add_string buf "\xef\xbf\xbd";
        go d
    | `Uchar u ->
        let c = Uchar.to_int u in
        (match c with
        | 0x22 -> Buffer.add_string buf "\\\""
        | 0x5c -> Buffer.add_string buf "\\\\"
        | 0x0a -> Buffer.add_string buf "\\n"
        | 0x0d -> Buffer.add_string buf "\\r"
        | 0x09 -> Buffer.add_string buf "\\t"
        | 0x08 -> Buffer.add_string buf "\\b"
        | 0x0c -> Buffer.add_string buf "\\f"
        | c when c < 0x20 -> escape c
        | c when c < 0x7f -> Buffer.add_char buf (Char.chr c)
        | 0x7f when not ensure_ascii -> Buffer.add_char buf '\x7f'
        | c when not ensure_ascii -> Buffer.add_utf_8_uchar buf (Uchar.of_int c)
        | c when c < 0x10000 -> escape c
        | c ->
            let c = c - 0x10000 in
            escape (0xd800 lor (c lsr 10));
            escape (0xdc00 lor (c land 0x3ff)));
        go d
  in
  (* Uutf drops an initial U+FEFF, which Python keeps: emit each leading one
     here and decode the rest. *)
  let rec lead i =
    if i + 3 <= String.length s && String.sub s i 3 = "\xef\xbb\xbf" then (
      if ensure_ascii then escape 0xfeff else Buffer.add_string buf "\xef\xbb\xbf";
      lead (i + 3))
    else i
  in
  let start = lead 0 in
  go (Uutf.decoder ~encoding:`UTF_8 (`String (String.sub s start (String.length s - start))));
  Buffer.add_char buf '"'

let dumps ?(ensure_ascii = true) ?(sort_keys = false) ?(compact = false) ?indent v =
  let buf = Buffer.create 256 in
  (* with an indent, Python's separators are (",", ": ") *)
  let item_sep = if compact || indent <> None then "," else ", " and key_sep = if compact then ":" else ": " in
  let newline level =
    match indent with
    | Some n ->
        Buffer.add_char buf '\n';
        Buffer.add_string buf (String.make (n * level) ' ')
    | None -> ()
  in
  let rec go level = function
    | `Null -> Buffer.add_string buf "null"
    | `Bool b -> Buffer.add_string buf (if b then "true" else "false")
    | `Int n -> Buffer.add_string buf (string_of_int n)
    | `Intlit s -> Buffer.add_string buf s
    | `Float f -> Buffer.add_string buf (float_repr f)
    | `String s -> add_string ~ensure_ascii buf s
    | `List [] -> Buffer.add_string buf "[]"
    | `List l ->
        Buffer.add_char buf '[';
        List.iteri
          (fun i x ->
            if i > 0 then Buffer.add_string buf item_sep;
            newline (level + 1);
            go (level + 1) x)
          l;
        newline level;
        Buffer.add_char buf ']'
    | `Assoc [] -> Buffer.add_string buf "{}"
    | `Assoc l ->
        let l = if sort_keys then List.stable_sort (fun (a, _) (b, _) -> compare a b) l else l in
        Buffer.add_char buf '{';
        List.iteri
          (fun i (k, x) ->
            if i > 0 then Buffer.add_string buf item_sep;
            newline (level + 1);
            add_string ~ensure_ascii buf k;
            Buffer.add_string buf key_sep;
            go (level + 1) x)
          l;
        newline level;
        Buffer.add_char buf '}'
    | `Tuple _ | `Variant _ -> Buffer.add_string buf "null"
  in
  go 0 v;
  Buffer.contents buf
