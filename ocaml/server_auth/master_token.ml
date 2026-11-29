(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = string

let min_chars = 32

let code_points text =
  let rec count i n =
    if i >= String.length text then n
    else
      let d = String.get_utf_8_uchar text i in
      count (i + Uchar.utf_decode_length d) (n + 1)
  in
  count 0 0

let of_file_text text =
  if not (String.is_valid_utf_8 text) then Error `Not_utf8
  else
    let token = Mesh_python_text.unicode_strip text in
    match code_points token with
    | 0 -> Error `Empty
    | n when n < min_chars -> Error (`Too_short n)
    | _ -> Ok token

let secret_matches ~candidate secret =
  candidate <> "" && secret <> "" && Eqaf.equal candidate secret

let matches t candidate = secret_matches ~candidate t

let cookie_value t generation =
  let n = (generation : Mesh_generation.t :> int) in
  let message =
    if n = 0 then "session-mesh" else "session-mesh\000gen=" ^ string_of_int n
  in
  Digestif.SHA256.(to_hex (hmac_string ~key:t message))

let session_token_signed t token =
  Mesh_wire.verify_session_token ~master_token:t token

let session_token_issue t ~name ~nonce =
  let key =
    Digestif.SHA256.(
      to_raw_string (hmac_string ~key:t "session-mesh/session-token/v1"))
  in
  let mac =
    Digestif.SHA256.(
      to_hex (hmac_string ~key ("ms1\000" ^ name ^ "\000" ^ nonce)))
  in
  String.concat "." [ "ms1"; name; nonce; mac ]

let view_key t =
  Digestif.SHA256.(to_raw_string (hmac_string ~key:t "session-mesh/view/v2"))
