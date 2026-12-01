(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Python's reading of a decoded JSON value, for the places where the scripts
    branch on a value's truth or print it with an f-string. *)

val truthy : Yojson.Safe.t -> bool
(** [bool(value)]: false for [None], [False], [0], [0.0], [""], [[]] and [{}].
*)

val str : Yojson.Safe.t -> string
(** [str(value)] for a scalar; a list or an object is written as JSON. *)
