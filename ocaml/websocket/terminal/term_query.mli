(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The query of a request target as aiohttp sees it ([request.query], yarl's
    [query_to_pairs]): pairs split on ['&'] only (an empty piece is a pair of
    empty strings), each at its first ['='] (none: an empty value), ['+'] read
    as a space and [%XX] escapes decoded; an invalid escape is kept as it is.
    Values are never split on [','] (unlike [Uri.query]). *)

type t

val of_target : string -> t
(** The part of the request target after its first ['?'] (none: empty). *)

val of_string : string -> t
(** A raw query string, without the ['?']. *)

val first : t -> string -> string option
(** [MultiDict.get]: the first value of the key. *)

val all : t -> string -> string list
val mem : t -> string -> bool

val keys : t -> string list
(** Every key, in order, repeated as often as it appears. *)
