(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A request method, compared case-sensitively as aiohttp does. *)

type t =
  | Get
  | Head
  | Post
  | Put
  | Delete
  | Patch
  | Options
  | Extension of string
      (** Any other RFC 9110 token, for example ["get"] (lower case is not
          [Get]). Only {!of_string} builds it. *)

val of_string : string -> (t, [> `Bad_method ]) result
(** {pre} the method field of the request line.
    {post} [Ok] for a non-empty RFC 9110 token; the seven names above give their
    constructor, any other token [Extension].
    {violators} an empty field, a byte outside [tchar].
    {violates} [Error `Bad_method]. *)

val to_string : t -> string
val equal : t -> t -> bool

val as_route_method : t -> t
(** [sessionauth._method]: [Head] reads as [Get], so a HEAD is authorised as the
    GET route aiohttp derives it from. Every other method is itself. *)
