(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A point in time, in seconds, as the caller's clock reads it.

    Invariant: finite. The library never reads a clock; every operation that
    depends on time takes an [Instant.t]. *)

type t = private float

val of_seconds : float -> t option
(** [None] for NaN and infinities. *)

val to_seconds : t -> float
