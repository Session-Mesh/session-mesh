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

    Python compares [1 == 1.0 == True], and an [int] with a [float] by their
    exact values: [9007199254740993 > 9007199254740992.0]. A JSON integer too
    large for OCaml ([`Intlit]) is still a Python [int]. *)

type json = Yojson.Safe.t

val decode : string -> json option
(** The text as [json.loads] reads it, [None] when it does not parse. No
    length bound (json.loads has none), a depth bound of 4096 (Python's own
    recursion limit refuses deeper text too). *)

val equal : json -> json -> bool
(** Python's [==] on the decoded values: numbers (booleans included) compare
    by exact value, objects whatever their key order. *)

val py_compare : json -> json -> int option
(** Python's order of two numbers (booleans included) by exact value: [-1],
    [0] or [1]; [None] when either is not a number or is NaN (every
    comparison with NaN is false). *)

val gt : json -> json -> bool
(** Python's [a > b] on two numbers; [false] for anything else. *)

val compare_num : json -> json -> int
(** Order of two values for which {!is_number} holds ({!py_compare}). *)

val is_number : json -> bool
(** [_number] of respawn.py and management.py: an [int] or a finite [float],
    never a boolean; an integer counts unless it rounds beyond the largest
    float ([math.isfinite] raises OverflowError, read as refused). *)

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
