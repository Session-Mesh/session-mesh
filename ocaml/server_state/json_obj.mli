(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A JSON object whose keys are known to be distinct.

    The decoders of this library take a parsed [Yojson.Safe.t]. This module is
    the single place where an object is opened, so that a duplicated key is
    refused once, at the boundary (Python's [json.loads] keeps the last value;
    the port refuses the body instead, which can only make an input fail that
    Python would have accepted).

    Invariant: {!keys} has no duplicate. *)

type t
type error = Not_an_object | Duplicate_key of string

val of_yojson : Yojson.Safe.t -> (t, error) result

val find : t -> string -> Yojson.Safe.t option
(** [find o k] is the value of key [k], [Some `Null] for an explicit null. *)

val mem : t -> string -> bool
val keys : t -> string list

val has_exactly : t -> string list -> bool
(** The keys of the object are exactly this set. *)

val within : t -> string list -> bool
(** Every key of the object is in this list. *)

val to_yojson : t -> Yojson.Safe.t
