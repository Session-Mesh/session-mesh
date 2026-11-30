(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let max_len = 60

let dropped cp =
  (cp >= 0x00 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x202a && cp <= 0x202e)
  || (cp >= 0x2066 && cp <= 0x2069)

let clean text =
  let b = Buffer.create (String.length text) in
  Uutf.String.fold_utf_8
    (fun () _ d ->
      let cp = match d with `Uchar u -> Uchar.to_int u | `Malformed _ -> 0xfffd in
      if cp = 0x09 || cp = 0x0a || cp = 0x0d then Buffer.add_char b ' '
      else if not (dropped cp) then Buffer.add_utf_8_uchar b (Uchar.of_int cp))
    () text;
  Mesh_python_text.prefix ~code_points:max_len (Mesh_python_text.collapse_spaces (Buffer.contents b))
