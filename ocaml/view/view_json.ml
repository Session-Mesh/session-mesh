(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t =
  | Null
  | Bool of bool
  | Int of int
  | Float of float
  | String of string
  | List of t list
  | Object of (string * t) list

let add_u16 b n = Buffer.add_string b (Printf.sprintf "\\u%04x" n)

let add_code_point ~ensure_ascii b cp raw =
  match cp with
  | 0x22 -> Buffer.add_string b "\\\""
  | 0x5c -> Buffer.add_string b "\\\\"
  | 0x0a -> Buffer.add_string b "\\n"
  | 0x0d -> Buffer.add_string b "\\r"
  | 0x09 -> Buffer.add_string b "\\t"
  | 0x08 -> Buffer.add_string b "\\b"
  | 0x0c -> Buffer.add_string b "\\f"
  | cp when cp < 0x20 -> add_u16 b cp
  | cp when ensure_ascii && cp >= 0x7f ->
      if cp >= 0x10000 then (
        let v = cp - 0x10000 in
        add_u16 b (0xd800 lor (v lsr 10));
        add_u16 b (0xdc00 lor (v land 0x3ff)))
      else add_u16 b cp
  | _ -> Buffer.add_string b raw

let string_literal ~ensure_ascii s =
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b '"';
  let n = String.length s in
  let rec go i =
    if i < n then (
      let d = String.get_utf_8_uchar s i in
      let len = Uchar.utf_decode_length d in
      if Uchar.utf_decode_is_valid d then
        add_code_point ~ensure_ascii b (Uchar.to_int (Uchar.utf_decode_uchar d)) (String.sub s i len)
      else
        (* surrogateescape: one lone surrogate per invalid byte; json.dumps
           writes it escaped whatever ensure_ascii says *)
        String.iter (fun c -> add_u16 b (0xdc00 + Char.code c)) (String.sub s i len);
      go (i + len))
  in
  go 0;
  Buffer.add_char b '"';
  Buffer.contents b

let float_repr f =
  if Float.is_nan f then "NaN"
  else if f = Float.infinity then "Infinity"
  else if f = Float.neg_infinity then "-Infinity"
  else
    let rec shortest p =
      let s = Printf.sprintf "%.*g" p f in
      if p >= 17 || float_of_string s = f then s else shortest (p + 1)
    in
    let s = shortest 1 in
    if String.exists (fun c -> c = '.' || c = 'e') s then s else s ^ ".0"

let rec dumps = function
  | Null -> "null"
  | Bool true -> "true"
  | Bool false -> "false"
  | Int i -> string_of_int i
  | Float f -> float_repr f
  | String s -> string_literal ~ensure_ascii:true s
  | List items -> "[" ^ String.concat ", " (List.map dumps items) ^ "]"
  | Object fields ->
      "{"
      ^ String.concat ", "
          (List.map (fun (k, v) -> string_literal ~ensure_ascii:true k ^ ": " ^ dumps v) fields)
      ^ "}"
