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
    (* The shortest digit string that reads back as [f]. Printf gives the
       closest decimal at each length, but below a power of two the interval
       that reads back as [f] is asymmetric and a neighbouring decimal can
       round-trip where the closest one does not (Python's repr takes it). *)
    let reads_back digits exponent =
      float_of_string (Printf.sprintf "%se%d" digits (exponent - String.length digits + 1)) = Float.abs f
    in
    let step digits exponent delta =
      (* [digits] plus or minus one in its last place; the exponent of the first digit follows. *)
      let b = Bytes.of_string digits in
      let rec go i =
        if i < 0 then None
        else
          let c = Char.code (Bytes.get b i) - 48 + delta in
          if c >= 0 && c <= 9 then (Bytes.set b i (Char.chr (c + 48)); Some ())
          else (Bytes.set b i (if delta > 0 then '0' else '9'); go (i - 1))
      in
      match go (Bytes.length b - 1) with
      | None -> None
      | Some () ->
          let d = Bytes.to_string b in
          if delta > 0 && d.[0] = '0' then Some ("1" ^ d, exponent + 1)
          else if delta < 0 && d.[0] = '0' then Some (String.sub d 1 (String.length d - 1) ^ "9", exponent - 1)
          else Some (d, exponent)
    in
    let rec shortest p =
      let s = Printf.sprintf "%.*e" p f in
      let abs_s = if s.[0] = '-' then String.sub s 1 (String.length s - 1) else s in
      let e_at = String.index abs_s 'e' in
      let digits = String.concat "" (String.split_on_char '.' (String.sub abs_s 0 e_at)) in
      let exponent = int_of_string (String.sub abs_s (e_at + 1) (String.length abs_s - e_at - 1)) in
      let near = List.filter_map (fun d -> step digits exponent d) [ 1; -1 ] in
      match List.find_opt (fun (d, e) -> reads_back d e) ((digits, exponent) :: near) with
      | Some found -> found
      | None -> if p >= 16 then (digits, exponent) else shortest (p + 1)
    in
    let digits, exponent = shortest 0 in
    let strip d = let n = ref (String.length d) in while !n > 1 && d.[!n - 1] = '0' do decr n done; String.sub d 0 !n in
    let digits = strip digits in
    let negative = f < 0. in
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
