(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The one JSON decoder of the terminal relay: strict RFC 8259, decoded once at
    the boundary (a browser text frame, a PTY host control frame).

    Refused, where Python's [json.loads] (which [server.py] uses) accepts: a
    duplicated object key (Python keeps the last), [NaN], [Infinity],
    [-Infinity], an integer outside OCaml's 63-bit range, an escaped lone
    surrogate, nesting deeper than 32. Refused by both: comments, raw control
    characters in strings, text that is not UTF-8, trailing data. Every
    divergence refuses: a message Python would act on may be dropped here, a
    message Python drops is never acted on. *)

val decode : string -> (Yojson.Safe.t, [ `Invalid ]) result
(** At most 256 KiB (the PTY host's small-frame bound). The result holds no
    [`Intlit], and every [`Float] is finite. *)

val exact_fields :
  string list -> Yojson.Safe.t -> (string -> Yojson.Safe.t) option
(** An object whose keys are exactly these (in any order): the lookup of its
    fields. *)

val number_equal : Yojson.Safe.t -> float -> bool
(** Python's [==] between a decoded number and a float: [`Int] and [`Float]
    compare by value; anything else is not equal. (Python also has [True == 1]:
    refused here.) *)

val to_string : Yojson.Safe.t -> string
(** Compact. Floats are written so that they read back as the same number; the
    text may differ from Python's [repr] (compared by value in the differential
    tests). *)
