(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [time.time()]: the system clock to the nanosecond, converted to a float as
    CPython converts it ([_PyTime_AsSecondsDouble]: whole seconds exactly,
    else the nanoseconds divided by 1e9). [Unix.gettimeofday] has only
    microseconds, so the dates the front writes would have fewer digits than
    the ones [server.py] writes. *)

val now : unit -> float
