(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let python_unicode_version = (15, 0)

let assigned u =
  match Uucp.Age.age u with
  | `Unassigned -> false
  | `Version (major, minor) ->
      compare (major, minor) python_unicode_version <= 0

let is_word u =
  Uchar.to_int u = 0x5F
  || assigned u
     && ((match Uucp.Gc.general_category u with
           | `Lu | `Ll | `Lt | `Lm | `Lo -> true
           | `Cc | `Cf | `Cn | `Co | `Cs | `Mc | `Me | `Mn | `Nd | `Nl | `No
           | `Pc | `Pd | `Pe | `Pf | `Pi | `Po | `Ps | `Sc | `Sk | `Sm | `So
           | `Zl | `Zp | `Zs ->
               false)
        ||
        match Uucp.Num.numeric_type u with
        | `De | `Di | `Nu -> true
        | `None -> false)

let delimiters = "/?#@:"

let nfkc_has_netloc_delimiter u =
  Uchar.to_int u >= 0x80
  && assigned u
  &&
  let b = Buffer.create 8 in
  Buffer.add_utf_8_uchar b u;
  let form = Uunf_string.normalize_utf_8 `NFKC (Buffer.contents b) in
  String.exists (fun c -> String.contains delimiters c) form

(* Each lead byte with the ranges its continuation bytes must fall in (the
   table of well-formed sequences, Unicode 3.9, table 3-7). A sequence cut
   short is one U+FFFD for the bytes read so far, and the decoding goes on at
   the byte that broke it: the maximal subpart rule CPython follows. *)
let continuations b0 =
  if b0 >= 0xC2 && b0 <= 0xDF then Some [ (0x80, 0xBF) ]
  else if b0 = 0xE0 then Some [ (0xA0, 0xBF); (0x80, 0xBF) ]
  else if (b0 >= 0xE1 && b0 <= 0xEC) || b0 = 0xEE || b0 = 0xEF then
    Some [ (0x80, 0xBF); (0x80, 0xBF) ]
  else if b0 = 0xED then Some [ (0x80, 0x9F); (0x80, 0xBF) ]
  else if b0 = 0xF0 then Some [ (0x90, 0xBF); (0x80, 0xBF); (0x80, 0xBF) ]
  else if b0 >= 0xF1 && b0 <= 0xF3 then
    Some [ (0x80, 0xBF); (0x80, 0xBF); (0x80, 0xBF) ]
  else if b0 = 0xF4 then Some [ (0x80, 0x8F); (0x80, 0xBF); (0x80, 0xBF) ]
  else None

let code_points text =
  let n = String.length text in
  let out = ref [] in
  let rec go i =
    if i < n then
      let b0 = Char.code text.[i] in
      if b0 < 0x80 then (
        out := b0 :: !out;
        go (i + 1))
      else
        match continuations b0 with
        | None ->
            out := 0xFFFD :: !out;
            go (i + 1)
        | Some ranges ->
            let lead_bits =
              match List.length ranges with
              | 1 -> b0 land 0x1F
              | 2 -> b0 land 0x0F
              | _ -> b0 land 0x07
            in
            let rec take j cp = function
              | [] ->
                  out := cp :: !out;
                  go j
              | (lo, hi) :: rest ->
                  if
                    j < n
                    && Char.code text.[j] >= lo
                    && Char.code text.[j] <= hi
                  then
                    take (j + 1)
                      ((cp lsl 6) lor (Char.code text.[j] land 0x3F))
                      rest
                  else (
                    out := 0xFFFD :: !out;
                    go j)
            in
            take (i + 1) lead_bits ranges
  in
  go 0;
  Array.of_list (List.rev !out)

let utf_8 cps =
  let b = Buffer.create (Array.length cps) in
  Array.iter (fun cp -> Buffer.add_utf_8_uchar b (Uchar.of_int cp)) cps;
  Buffer.contents b
