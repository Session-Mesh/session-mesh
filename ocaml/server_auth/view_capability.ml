(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type mode = File | Directory
type t = { mode : mode; expiry : int; mac : string }

let is_digit c = c >= '0' && c <= '9'
let is_lower_hex c = is_digit c || (c >= 'a' && c <= 'f')

let parse ~now text =
  match String.split_on_char '.' text with
  | [ "v2"; mode; exp; mac ] -> (
      let mode =
        match mode with "f" -> Some File | "d" -> Some Directory | _ -> None
      in
      let exp_ok =
        let n = String.length exp in
        n >= 1 && n <= 12 && exp.[0] <> '0' && String.for_all is_digit exp
      in
      let mac_ok = String.length mac = 32 && String.for_all is_lower_hex mac in
      match mode with
      | Some mode when exp_ok && mac_ok ->
          let expiry = int_of_string exp in
          if Float.of_int expiry <= now then Error `Expired
          else Ok { mode; expiry; mac }
      | Some _ | None -> Error `Forbidden)
  | _ -> Error `Forbidden

let mode t = t.mode
let expiry t = t.expiry

let mac token mode ~expiry ~scope =
  let key = Master_token.derive token "session-mesh/view/v2" in
  let m = match mode with File -> "f" | Directory -> "d" in
  let message =
    String.concat "\000" [ "view2"; m; string_of_int expiry; scope ]
  in
  String.sub Digestif.SHA256.(to_hex (hmac_string ~key message)) 0 32

let covers token t ~scope =
  Eqaf.equal t.mac (mac token t.mode ~expiry:t.expiry ~scope)
