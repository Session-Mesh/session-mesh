(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* [need] continuation bytes are still expected; the next one must lie in
   [lo..hi] (narrower than 80..BF only right after some lead bytes, which is how
   overlong forms, surrogates and code points above U+10FFFF are refused). *)
type t = { need : int; lo : int; hi : int }

let start = { need = 0; lo = 0x80; hi = 0xBF }

let lead b =
  if b < 0x80 then Some start
  else if b < 0xC2 then None
  else if b < 0xE0 then Some { need = 1; lo = 0x80; hi = 0xBF }
  else if b = 0xE0 then Some { need = 2; lo = 0xA0; hi = 0xBF }
  else if b = 0xED then Some { need = 2; lo = 0x80; hi = 0x9F }
  else if b < 0xF0 then Some { need = 2; lo = 0x80; hi = 0xBF }
  else if b = 0xF0 then Some { need = 3; lo = 0x90; hi = 0xBF }
  else if b < 0xF4 then Some { need = 3; lo = 0x80; hi = 0xBF }
  else if b = 0xF4 then Some { need = 3; lo = 0x80; hi = 0x8F }
  else None

let feed state s ~off ~len =
  if off < 0 || len < 0 || off > String.length s - len then
    invalid_arg "Ws_utf8.feed";
  let rec go st i =
    if i = off + len then Ok st
    else
      let b = Char.code (String.unsafe_get s i) in
      if st.need = 0 then
        match lead b with Some st -> go st (i + 1) | None -> Error `Invalid
      else if b < st.lo || b > st.hi then Error `Invalid
      else go { need = st.need - 1; lo = 0x80; hi = 0xBF } (i + 1)
  in
  go state off

let complete st = st.need = 0

let valid s =
  match feed start s ~off:0 ~len:(String.length s) with
  | Ok st -> complete st
  | Error `Invalid -> false
