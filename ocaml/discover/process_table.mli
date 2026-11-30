(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The process table of [discover.py] and where it comes from.

    [discover] needs the processes of the machine; on Linux they are [/proc],
    elsewhere the PTY host's answer to [{"op": "processes"}]. [ptyhost] imports
    [discover] and [discover] used to import [ptyhost] lazily: here the PTY
    host is the {!HOST} argument of {!Host_source.Make}, so no module of this
    library depends on the PTY host's. *)

type stat = {
  comm : string;
  state : string;
  ppid : int;
  pgrp : int;
  sid : int;
  tty_nr : int;
  tpgid : int;
}
(** [read_stat]'s tuple. *)

val present_unknown : stat
(** ["?"], ["?"], -1, -1, -1, 0, -1: a process that exists but is not
    described (never "gone"). *)

type t
(** [snapshot()]: pid to stat, and whether the table is known to list every
    process. *)

val of_list : ?complete:bool -> (int * stat) list -> t
(** Later entries replace earlier ones of the same pid. [complete] defaults to
    true (a Linux table). *)

val find : t -> int -> stat option
val pids : t -> int list
(** Ascending. *)

val known_complete : t -> bool
(** [known_complete]: true for a Linux table. *)

(** [/proc/<pid>/stat]. *)
module Proc_stat : sig
  val decode : string -> string
  (** [read_proc_text]: bytes as text, an undecodable byte becoming U+FFFD. *)

  val parse : string -> (stat, [ `Malformed ]) result
  (** [read_stat] on the text of the file. Python lets [ValueError] and
      [IndexError] escape on a malformed line; here it is [Error], and the
      caller decides (the table builder skips nothing: see {!of_proc}). *)
end

(** The rows the PTY host sends for [{"op": "processes"}]. *)
module Host_rows : sig
  val unknown_name : string
  (** ["?"] *)

  val stat_of_row : Yojson.Safe.t -> stat option
  (** [_stat_of]: [None] unless [comm] and [state] are strings and [pid],
      [ppid], [pgrp], [sid], [tpgid] are integers (not booleans). [tty_nr] is
      0. *)

  val argv_of_row : Yojson.Safe.t -> string list option
  (** [_argv_of]: the argv as bytes, [None] when absent or not all strings. *)

  val tty_of_path : string -> string option
  (** [_host_tty]: the path when it is [/dev/pts/N] or [/dev/ttysN]. *)

  type snapshot = {
    table : t;
    rows : (int * Yojson.Safe.t) list;  (** pid to the host row of this table *)
    answered : bool;  (** the host replied with a table *)
  }

  val of_reply : Yojson.Safe.t option -> snapshot
  (** [_host_snapshot] on the host's reply: [complete] only when the host said
      so and every row was readable. *)
end

(** The facts of the latest host answers ([_facts]): shared, short-lived. *)
module Facts : sig
  type t

  val create : unit -> t
  val seconds : float
  (** 5 s *)

  val remember : t -> now:float -> (int * Yojson.Safe.t) list -> complete:bool -> unit
  (** A complete table replaces the facts, a partial one adds to those still
      fresh. *)

  val fact : t -> now:float -> int -> string -> Yojson.Safe.t option
  (** One field of the latest fresh host row of this pid. *)
end

(** What [discover] asks of a process source. *)
module type SOURCE = sig
  val snapshot : unit -> t
  val read_stat : int -> stat option
  (** [None]: the process is gone. *)

  val cmdline : int -> string list
  val cwd : int -> string option
  val tty_of : int -> string option
  val proc_start : int -> float
  (** 0 when unknown. *)
end

(** The PTY host, as [discover] uses it: this is what [ptyhost] provides. *)
module type HOST = sig
  val request_sync : Yojson.Safe.t -> timeout:float -> Yojson.Safe.t option
  (** [ptyhost.request_sync]: the reply, [None] when the host did not answer. *)

  val now : unit -> float
  (** [time.monotonic()] *)

  val process_exists : int -> [ `Exists | `Gone | `Denied ]
  (** [os.kill(pid, 0)]: [`Denied] is a process of another account. *)

  val darwin : bool
end

(** [discover]'s non-Linux source over the PTY host. *)
module Host_source (H : HOST) : sig
  include SOURCE

  val host_timeout : float
  (** 1 s *)

  val known_complete : t -> bool
end
