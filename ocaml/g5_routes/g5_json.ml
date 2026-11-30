(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type tree = Yojson.Safe.t

let limits =
  {
    Mesh_jsonl_value.max_bytes = 1 lsl 20;
    max_depth = 128;
    invalid_utf8 = Reject;
  }

let decode text =
  match Mesh_jsonl_value.decode limits text with
  | Ok t -> Some t
  | Error _ -> None

let rec has_duplicate : tree -> bool = function
  | `Assoc l ->
      let ks = List.map fst l in
      List.length (List.sort_uniq String.compare ks) <> List.length ks
      || List.exists (fun (_, v) -> has_duplicate v) l
  | `List l -> List.exists has_duplicate l
  | _ -> false

(* The shared decoder keeps the last of a repeated key; this reads the tree
   without that step, with the same length, depth and text policy. *)
let decode_unique text =
  let text =
    if String.length text >= 3 && String.sub text 0 3 = "\xEF\xBB\xBF" then
      String.sub text 3 (String.length text - 3)
    else text
  in
  if String.length text > limits.max_bytes then None
  else
    match Mesh_jsonl_value.prescan ~max_depth:limits.max_depth text with
    | Error _ -> None
    | Ok () -> (
        if not (String.is_valid_utf_8 text) then None
        else
          let text = Mesh_jsonl_value.replace_lone_surrogates text in
          match Yojson.Safe.from_string text with
          | exception _ -> None
          | t -> if has_duplicate t then None else Some t)

let is_int : tree -> bool = function `Int _ | `Intlit _ -> true | _ -> false

let is_nonneg_int : tree -> bool = function
  | `Int n -> n >= 0
  | `Intlit s -> String.length s > 0 && s.[0] <> '-'
  | _ -> false

let equals_int n : tree -> bool = function `Int m -> m = n | _ -> false
let keys l = List.sort String.compare (List.map fst l)

let has_exact_keys l expected =
  let ks = List.sort_uniq String.compare (List.map fst l) in
  List.length ks = List.length l && ks = List.sort_uniq String.compare expected

let py_len s =
  let n = ref 0 in
  String.iter (fun c -> if Char.code c land 0xC0 <> 0x80 then incr n) s;
  !n

let escape_string buf s =
  Buffer.add_char buf '"';
  let i = ref 0 in
  let len = String.length s in
  while !i < len do
    let d = String.get_utf_8_uchar s !i in
    let u = Uchar.to_int (Uchar.utf_decode_uchar d) in
    i := !i + Uchar.utf_decode_length d;
    match u with
    | 0x22 -> Buffer.add_string buf "\\\""
    | 0x5c -> Buffer.add_string buf "\\\\"
    | 0x0a -> Buffer.add_string buf "\\n"
    | 0x0d -> Buffer.add_string buf "\\r"
    | 0x09 -> Buffer.add_string buf "\\t"
    | 0x08 -> Buffer.add_string buf "\\b"
    | 0x0c -> Buffer.add_string buf "\\f"
    | u when u < 0x20 || (u >= 0x7f && u < 0x10000) ->
        Buffer.add_string buf (Printf.sprintf "\\u%04x" u)
    | u when u >= 0x10000 ->
        let v = u - 0x10000 in
        Buffer.add_string buf
          (Printf.sprintf "\\u%04x\\u%04x"
             (0xd800 lor (v lsr 10))
             (0xdc00 lor (v land 0x3ff)))
    | u -> Buffer.add_char buf (Char.chr u)
  done;
  Buffer.add_char buf '"'

let float_repr f =
  let try_ p = Printf.sprintf "%.*g" p f in
  let s =
    let a = try_ 15 in
    if float_of_string a = f then a
    else
      let b = try_ 16 in
      if float_of_string b = f then b else try_ 17
  in
  if String.contains s '.' || String.contains s 'e' || String.contains s 'n'
  then s
  else s ^ ".0"

let dumps (t : tree) =
  let buf = Buffer.create 256 in
  let rec go : tree -> unit = function
    | `Null -> Buffer.add_string buf "null"
    | `Bool b -> Buffer.add_string buf (if b then "true" else "false")
    | `Int n -> Buffer.add_string buf (string_of_int n)
    | `Intlit s -> Buffer.add_string buf s
    | `Float f -> Buffer.add_string buf (float_repr f)
    | `String s -> escape_string buf s
    | `List l ->
        Buffer.add_char buf '[';
        List.iteri
          (fun i v ->
            if i > 0 then Buffer.add_string buf ", ";
            go v)
          l;
        Buffer.add_char buf ']'
    | `Assoc l ->
        Buffer.add_char buf '{';
        List.iteri
          (fun i (k, v) ->
            if i > 0 then Buffer.add_string buf ", ";
            escape_string buf k;
            Buffer.add_string buf ": ";
            go v)
          l;
        Buffer.add_char buf '}'
  in
  go t;
  Buffer.contents buf
