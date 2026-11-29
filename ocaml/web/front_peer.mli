(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The client's TCP peer, the one fact the forwarded-field rule and the
    origin check read from the connection. *)

type t = Loopback | Remote

val of_sockaddr : Eio.Net.Sockaddr.stream -> t
(** 127.0.0.0/8, [::1] and their IPv4-mapped forms are [Loopback], as
    [_from_loopback] reads them; anything else is [Remote]. *)

val to_view : t -> Request_view.peer
