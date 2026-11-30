(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = Loopback | Remote

let mapped_prefix = String.make 10 '\000' ^ "\255\255"
let ipv6_loopback = String.make 15 '\000' ^ "\001"

let of_sockaddr : Eio.Net.Sockaddr.stream -> t = function
  | `Unix _ -> Remote
  | `Tcp (ip, _) ->
      let raw = (ip :> string) in
      if String.length raw = 4 then
        if raw.[0] = '\127' then Loopback else Remote
      else if raw = ipv6_loopback then Loopback
      else if
        String.length raw = 16
        && String.sub raw 0 12 = mapped_prefix
        && raw.[12] = '\127'
      then Loopback
      else Remote

let to_view = function
  | Loopback -> Request_view.Loopback
  | Remote -> Request_view.Remote

let cap_key (address : Eio.Net.Sockaddr.stream) =
  match (of_sockaddr address, address) with
  | Loopback, _ | Remote, `Unix _ -> None
  | Remote, `Tcp (ip, _) -> (
      (* an IPv4-mapped address counts as its IPv4 address *)
      let raw = (ip :> string) in
      match String.length raw with
      | 16 when String.sub raw 0 12 = mapped_prefix ->
          Some (String.sub raw 12 4)
      | _ -> Some raw)
