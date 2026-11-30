(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t =
  | Normal
  | Going_away
  | Protocol_error
  | Invalid_payload
  | Policy_logout
  | Message_too_big
  | Internal_error
  | Restart

let to_int = function
  | Normal -> 1000
  | Going_away -> 1001
  | Protocol_error -> 1002
  | Invalid_payload -> 1007
  | Policy_logout -> 1008
  | Message_too_big -> 1009
  | Internal_error -> 1011
  | Restart -> 1012

let reason = function
  | Policy_logout -> "logout"
  | Restart -> "restart"
  | Normal | Going_away | Protocol_error | Invalid_payload | Message_too_big
  | Internal_error ->
      ""

let payload code =
  let reason = reason code in
  let b = Buffer.create (2 + String.length reason) in
  Buffer.add_uint16_be b (to_int code);
  Buffer.add_string b reason;
  Buffer.contents b

type received = No_status | Status of { code : int; reason : string }

let sendable code =
  (code >= 1000 && code <= 1003)
  || (code >= 1007 && code <= 1014)
  || (code >= 3000 && code <= 4999)

let of_payload p =
  match String.length p with
  | 0 -> Ok No_status
  | 1 -> Error Protocol_error
  | n when n > 125 -> Error Protocol_error
  | n ->
      let code = String.get_uint16_be p 0 in
      let reason = String.sub p 2 (n - 2) in
      if not (sendable code) then Error Protocol_error
      else if not (Ws_utf8.valid reason) then Error Invalid_payload
      else Ok (Status { code; reason })
