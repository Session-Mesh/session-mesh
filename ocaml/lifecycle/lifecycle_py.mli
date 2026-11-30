(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The Python value semantics the lifecycle modules rely on, over JSON values
    decoded once by {!Mesh_jsonl_value.decode} (the shared decoder: last value
    of a duplicated key, NaN and Infinity accepted, lone surrogates read as
    U+FFFD).

    Python compares [1 == 1.0 == True]; a JSON integer too large for OCaml
    ([`Intlit]) is a Python [int] too large for a float, which [math.isfinite]
    refuses. *)

type json = Yojson.Safe.t

val decode : string -> json option
(** The text as [json.loads] reads it, [None] when it does not parse. No
    length bound beyond 64 MiB, a depth bound of 4096 (Python's own recursion
    limit refuses deeper text too). *)

val equal : json -> json -> bool
(** Python's [==] on the decoded values: numbers (booleans included) compare
    by value, objects whatever their key order. *)

val compare_num : json -> json -> int
(** Order of two values for which {!is_number} holds. *)

val is_number : json -> bool
(** [_number] of respawn.py and management.py: an [int] or a finite [float],
    never a boolean, never an integer too large for a float. *)

val is_plain_number : json -> bool
(** [_number] of organize.py: an [int] or a [float] (finite or not), never a
    boolean; an [`Intlit] counts (Python's int). *)

val to_float : json -> float
(** The value of a number ([nan] for anything else). *)

val is_int : json -> bool
(** [isinstance(v, int) and not isinstance(v, bool)] for a value that fits an
    OCaml [int]. *)

val get : json -> string -> json
(** [d.get(key)] of an object, [`Null] when absent or when not an object. *)

val mem : json -> string -> bool

val truthy : json -> bool
(** Python truthiness. *)

val str : json -> string
(** Python's [str()] of the value ([None], [True], [{'a': 1}], ...). *)

val code_points : string -> int
(** [len()] of the string. *)

val fullmatch_class : (char -> bool) -> min:int -> max:int -> string -> bool
(** [re.fullmatch("[class]{min,max}", s)] for an ASCII character class. *)

val is_hex64 : string -> bool
(** [re.fullmatch(r"[0-9a-f]{64}", s)]. *)
