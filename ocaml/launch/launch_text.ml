(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let is_space_at s i =
  let d = String.get_utf_8_uchar s i in
  if
    Uchar.utf_decode_is_valid d
    && Mesh_python_text.is_unicode_space
         (Uchar.to_int (Uchar.utf_decode_uchar d))
  then Some (Uchar.utf_decode_length d)
  else None

(* The start of the code point that ends at byte [e] (exclusive), when the
   bytes before [e] end with one whole valid one. *)
let last_char_start s e =
  let rec back k =
    if k > 4 || e - k < 0 then None
    else
      let i = e - k in
      let d = String.get_utf_8_uchar s i in
      if Uchar.utf_decode_is_valid d && Uchar.utf_decode_length d = k then
        Some i
      else back (k + 1)
  in
  back 1

let lstrip_index s =
  let n = String.length s in
  let rec go i =
    if i >= n then n
    else match is_space_at s i with Some l -> go (i + l) | None -> i
  in
  go 0

let rstrip_index s lo =
  let rec go e =
    if e <= lo then lo
    else
      match last_char_start s e with
      | Some i when i >= lo && is_space_at s i <> None -> go i
      | _ -> e
  in
  go (String.length s)

let strip s =
  let lo = lstrip_index s in
  let hi = rstrip_index s lo in
  String.sub s lo (hi - lo)

let lstrip s =
  let lo = lstrip_index s in
  String.sub s lo (String.length s - lo)

(* A byte that is not UTF-8 counts as one code point, as Python's
   surrogateescape text reads it. *)
let step s i =
  let d = String.get_utf_8_uchar s i in
  if Uchar.utf_decode_is_valid d then Uchar.utf_decode_length d else 1

let code_points s =
  let n = String.length s in
  let rec go i k = if i >= n then k else go (i + step s i) (k + 1) in
  go 0 0

let has_two_words s =
  (* len(s.split()) > 1 *)
  let n = String.length s in
  let rec go i in_word words =
    if i >= n then words > 1
    else
      match is_space_at s i with
      | Some l -> go (i + l) false words
      | None ->
          let l = step s i in
          if in_word then go (i + l) true words
          else if words >= 1 then true
          else go (i + l) true (words + 1)
  in
  go 0 false 0

let partition s c =
  match String.index_opt s c with
  | Some i ->
      (String.sub s 0 i, true, String.sub s (i + 1) (String.length s - i - 1))
  | None -> (s, false, "")

let before_equals s =
  let k, _, _ = partition s '=' in
  k

let basename p =
  match String.rindex_opt p '/' with
  | Some i -> String.sub p (i + 1) (String.length p - i - 1)
  | None -> p

let is_abs p = String.length p > 0 && p.[0] = '/'

let path_parts p =
  List.filter (fun x -> x <> "" && x <> ".") (String.split_on_char '/' p)

let drop_prefix ~prefix s =
  if String.starts_with ~prefix s then
    Some
      (String.sub s (String.length prefix)
         (String.length s - String.length prefix))
  else None
