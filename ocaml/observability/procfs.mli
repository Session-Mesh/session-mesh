(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [_read_process] and [_read_start_ticks]: one direct scalar read of
    [/proc/<pid>/stat] and [/proc/<pid>/statm], with the incarnation of the
    process rechecked. The files are read through {!FS}, so a test builds a
    procfs layout in a temporary directory and a reader can be slow or fail.

    {b Contract.} Nothing here raises: every failure Python catches
    ([OSError], [IndexError], [TypeError], [ValueError]) is [None]. Only the
    numbers this module is sure about are typed ({!Start_ticks.t},
    {!Cpu_ticks.t}, {!Rss.t}, {!Clock_hz.t}); a {!Reading.t} still holds the
    integers as read, because Python validates them where it uses them. *)

(** Time since boot in clock ticks, never negative. *)
module Start_ticks : sig
  type t = private int

  val of_int : int -> t option
  val to_int : t -> int
  val equal : t -> t -> bool
end

(** CPU time of a process in clock ticks: never negative, at most 2{^53}
    (above it Python's exact integer division and a float division can differ
    in the last bit: 2.8 million CPU-years at 100 Hz, unreachable). *)
module Cpu_ticks : sig
  type t = private int

  val of_int : int -> t option
  val to_int : t -> int
end

(** Resident set size in bytes, never negative. *)
module Rss : sig
  type t = private int

  val of_int : int -> t option
  val to_int : t -> int
end

(** [os.sysconf("SC_CLK_TCK")]: positive, at most 2{^53}. *)
module Clock_hz : sig
  type t = private int

  val of_int : int -> t option
  val to_int : t -> int
end

(** What one read of a process returned ([_read_process]'s dict). *)
module Reading : sig
  type t = { sid : int; start_ticks : int; cpu_ticks : int; rss_bytes : int }
  (** The integers of the files as they are, and [rss_bytes] in bytes: a
      consumer validates them ({!Start_ticks.of_int}, ...) before it relies on
      them. *)
end

val parse_stat : Uchar.t array -> (int * int * int) option
(** [_parse_stat]: the text of a stat file to [(sid, cpu_ticks, start_ticks)]
    with [cpu_ticks] the sum of the 14th and 15th fields; [None] for a line
    that has no [")"], too few fields or a field that is not an integer. *)

(** What the reads need from the machine. *)
module type FS = sig
  val linux : bool
  (** [sys.platform == "linux"]: elsewhere there is no procfs, no metrics. *)

  val page_size : unit -> int option
  (** [os.sysconf("SC_PAGE_SIZE")] *)

  val read_file : string -> string option
  (** All the bytes of a file; [None] on any I/O error. The path is
      [/proc/<pid>/stat] or [/proc/<pid>/statm]. *)
end

module Make (F : FS) : sig
  val read_process : Pid.t -> Reading.t option
  (** [None] unless both reads of the stat file parse, agree on the session id
      and the start time, and the statm file gives a resident size. *)

  val read_start_ticks : Pid.t -> Start_ticks.t option
end
