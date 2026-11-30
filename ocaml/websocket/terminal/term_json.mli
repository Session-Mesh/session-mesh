(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The JSON of the terminal relay (a browser text frame, a PTY host control
    frame), decoded once at the boundary by {!Mesh_jsonl_value.decode}. *)

val decode : string -> (Yojson.Safe.t, [ `Invalid ]) result
(** At most 256 KiB (the PTY host's small-frame bound) and 32 levels of
    nesting; text that is not UTF-8 is refused. The policy is the shared
    decoder's (comments and unquoted keys refused, last duplicate key kept, lone
    surrogates read as U+FFFD, [NaN] and [Infinity] read as floats); the closed
    schemas that follow match only the shapes they expect. *)

val exact_fields :
  string list -> Yojson.Safe.t -> (string -> Yojson.Safe.t) option
(** An object whose keys are exactly these (in any order): the lookup of its
    fields. *)

val number_equal : Yojson.Safe.t -> float -> bool
(** Equality between a decoded number and a float: [`Int] and [`Float]
    compare by value; anything else is not equal. (Python also has [True == 1]:
    refused here.) *)

val to_string : Yojson.Safe.t -> string
(** Compact. Floats are written so that they read back as the same number; the
    text may differ from Python's [repr] (compared by value in the differential
    tests). *)
