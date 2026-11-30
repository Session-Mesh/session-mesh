(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The client's TCP peer, the one fact the forwarded-field rule and the origin
    check read from the connection. *)

type t = Loopback | Remote

val of_sockaddr : Eio.Net.Sockaddr.stream -> t
(** 127.0.0.0/8, [::1] and their IPv4-mapped forms are [Loopback], as
    [_from_loopback] reads them; anything else is [Remote]. *)

val to_view : t -> Request_view.peer

val cap_key : Eio.Net.Sockaddr.stream -> string option
(** The address an unproven connection counts for in the per-peer cap
    ({!Ws_http.run}'s [peer_key]): the socket's IP address (an IPv4-mapped one
    as its IPv4 address), never a forwarded field; [None] for a [Loopback] peer,
    not capped: behind [tailscale serve] every client is 127.0.0.1. Loopback
    connections still count in the unproven pool. *)
