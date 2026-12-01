(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The machine's [/proc], [sysconf] and [sys.platform], for {!Collector}'s
    effects. The listing producer supplies the clocks and the process table
    ([discover.snapshot]); this module is what Python's [_read_process],
    [_read_start_ticks] and [_clock_ticks] use. *)

val linux : bool
val page_size : unit -> int option
val clock_ticks : unit -> int option
(** [os.sysconf("SC_CLK_TCK")], [None] unless positive. *)

val read_process : Pid.t -> Procfs.Reading.t option
val read_start_ticks : Pid.t -> Procfs.Start_ticks.t option
