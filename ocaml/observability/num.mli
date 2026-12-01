(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A finite JSON number as Python keeps it: an [int] or a [float], never a
    boolean, never NaN or an infinity.

    {b Contract.} {b post} every [t] is finite; an integer is below 2{^61} in
    absolute value, so that the difference of two of them cannot overflow
    (Python's integers have no bound: an integer of 62 bits or more is read as
    "not a usable number", see {!of_json}). *)

type t = private Int of int | Float of float

val of_json : Yojson.Safe.t -> t option
(** [None] for anything but a finite [`Int] or [`Float] below the bound:
    a boolean, a string, an [`Intlit], NaN, an infinity. *)

val to_json : t -> Yojson.Safe.t
val of_float : float -> t option
(** [None] unless finite. *)

val to_float : t -> float
val compare : t -> t -> int
(** The numeric order of Python, exact between an int and a float. *)

val equal : t -> t -> bool
(** [1 == 1.0]. *)

val sub : t -> t -> t option
(** Python's [a - b]: int when both are ints, float otherwise; [None] when the
    float result is not finite (Python then raises in [_metric]). *)

val of_int : int -> t option
(** [None] at 2{^61} and above in absolute value. *)
