(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = { raw : string; path : string; path_safe : string; query : string option }

let hex_value = function
  | '0' .. '9' as c -> Some (Char.code c - Char.code '0')
  | 'a' .. 'f' as c -> Some (Char.code c - Char.code 'a' + 10)
  | 'A' .. 'F' as c -> Some (Char.code c - Char.code 'A' + 10)
  | _ -> None

(* The decoded path, and the same with the bytes that came from %2F and %25
   written back as "%2F" and "%25" (yarl's [path_safe]). *)
let decode raw =
  let n = String.length raw in
  let buffer = Buffer.create n and safe = Buffer.create n in
  let rec go i =
    if i >= n then Ok (Buffer.contents buffer, Buffer.contents safe)
    else
      match raw.[i] with
      | '%' when i + 2 < n -> (
          match (hex_value raw.[i + 1], hex_value raw.[i + 2]) with
          | Some hi, Some lo ->
              let c = Char.chr ((hi * 16) + lo) in
              Buffer.add_char buffer c;
              (match c with
              | '/' -> Buffer.add_string safe "%2F"
              | '%' -> Buffer.add_string safe "%25"
              | c -> Buffer.add_char safe c);
              go (i + 3)
          | None, _ | _, None -> Error `Bad_target)
      | '%' -> Error `Bad_target
      | c ->
          Buffer.add_char buffer c;
          Buffer.add_char safe c;
          go (i + 1)
  in
  go 0

let visible c = c >= '\x21' && c <= '\x7e'
let control c = c < '\x20' || c = '\x7f'

let parse raw =
  if
    String.length raw = 0
    || raw.[0] <> '/'
    || (not (String.for_all visible raw))
    || String.contains raw '#'
  then Error `Bad_target
  else
    let raw_path, query =
      match String.index_opt raw '?' with
      | None -> (raw, None)
      | Some i ->
          ( String.sub raw 0 i,
            Some (String.sub raw (i + 1) (String.length raw - i - 1)) )
    in
    match decode raw_path with
    | Error `Bad_target -> Error `Bad_target
    | Ok (path, path_safe) ->
        if String.exists control path || not (String.is_valid_utf_8 path) then
          Error `Bad_target
        else Ok { raw; path; path_safe; query }

let path t = t.path
let path_safe t = t.path_safe
let raw t = t.raw
let query t = t.query
