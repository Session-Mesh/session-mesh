(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What authentication reads of a request: its method, target, headers, the
    connection's peer and scheme. Nothing here is trusted: it is the input the
    checks run on. *)

type peer =
  | Loopback  (** A TCP peer in 127.0.0.0/8, [::1] or [::ffff:127.x.y.z]. *)
  | Remote  (** Any other TCP peer. *)
  | Unix_socket  (** No IP peer: [_from_loopback] is false, as in Python. *)

type scheme = Http | Https
type t

type header_count =
  | Absent
  | One of string
  | Many
      (** How many times a header occurs. [auth_mw] reads the first occurrence
          ([headers.get]); this library refuses to choose and treats [Many] as a
          failed check wherever the header carries a credential or an origin. *)

val make :
  meth:Http_method.t ->
  target:Request_target.t ->
  headers:(string * string) list ->
  peer:peer ->
  scheme:scheme ->
  (t, [> `Missing_host | `Duplicate_host ]) result
(** {pre} [headers] in received order, names in any case, values with the
    surrounding whitespace already removed by the HTTP parser.
    {post} [Ok] with exactly one [Host] header.
    {violators} no [Host] header, or more than one.
    {violates} [Error]: aiohttp answers both with 400 for HTTP/1.1. For an
    HTTP/1.0 request without [Host] it would use the machine's name; this
    library refuses it (stricter). *)

val meth : t -> Http_method.t
val target : t -> Request_target.t
val path : t -> string
val peer : t -> peer
val scheme : t -> scheme
val host : t -> string

val header : t -> string -> header_count
(** [header t name], [name] compared case-insensitively. *)

val has_header : t -> string -> bool
(** [name in request.headers]: present at least once, even empty. *)
