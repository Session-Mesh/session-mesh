(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A bounded registry of content-free [board.updated] reference signals (port
    of [signalbus.py]).

    Signals are hints, not a queue: {!Make.snapshot} does not consume, and a
    restart forgets everything. A producer's payload is never stored: only the
    fields of {!reference} survive, rebuilt from the decoded envelope.

    The registry is persistent (immutable): every operation returns the next
    registry. The private identity of an entry (for example a board's creation
    time) is a type parameter of the functor, so it can be neither serialised by
    accident nor read back through {!Make.snapshot}; it shares the entry's
    eviction. *)

module Limit : sig
  type t

  val of_int : int -> t option
  (** [None] unless positive (Python: [ValueError "Invalid signal limit"]). *)

  val to_int : t -> int

  val default : t
  (** 256 *)
end

(** The publication time as the envelope wrote it: Python keeps an integer an
    integer, and so does [snapshot()]. *)
type at = At_int of int | At_float of float  (** finite *)

type reference = private {
  id : string;  (** the board; also the envelope's [source] *)
  version : int;  (** non-negative *)
  at : at;
}
(** A declared v0 board reference. Only {!reference_of_yojson} builds one. *)

val at_seconds : reference -> float

val reference_of_yojson : Yojson.Safe.t -> reference option
(** Accepts only the object with exactly the keys [v, type, source, object, at],
    [v] equal to 0, [type = "board.updated"], [object] with exactly
    [kind = "board", id, version], [source = object.id], [version] a
    non-negative integer (not a boolean, not a float), [at] a finite number (not
    a boolean).

    Known quirks kept from Python: [v] may also be [false] or [0.0]
    ([False == 0]); no range check on [at], no check on [id]. Differences,
    deliberate: a duplicated key is refused; an integer [version] or [at] of
    2{^ 62} or more in magnitude (outside OCaml's [int]) is refused, where
    Python accepts any size. *)

val reference_to_yojson : reference -> Yojson.Safe.t
(** The envelope shape of [snapshot()]; [at] keeps its number kind ([5] stays
    [5], [5.0] stays [5.0]). *)

type error = Invalid_signal

module Make (I : sig
  type t
end) : sig
  type t

  val create : Limit.t -> t

  val publish : t -> Yojson.Safe.t -> identity:I.t -> (t, error) result
  (** Stores under the key of the object, moves it to the most recent position
      and evicts the oldest while over the limit. *)

  val snapshot : t -> reference list
  (** Oldest first, without identity. *)

  val discard : t -> signal_type:string -> kind:string -> id:string -> t * bool

  val discard_if : t -> (reference -> I.t -> bool) -> t * int
  (** Removes the entries the predicate holds for; the number removed. The
      predicate sees the entries in publication order (oldest first), as Python
      does.

      Difference, runtime-only: if the predicate raises, the exception
      propagates and nothing is removed (the registry is a value, the caller
      keeps the previous one), where Python keeps the removals made before the
      exception. The two predicates of [server.py] are total on a decoded
      reference (dictionary lookups and comparisons), so they do not raise. *)

  val clear : t -> t
  val length : t -> int
end
