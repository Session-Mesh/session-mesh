(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The file and [/proc] reads of [discover.py], as Python performs them on
    Linux: [os.stat] times ([sec + nsec * 1e-9]), [glob.glob] (directory
    order, hidden names skipped, [fnmatch] patterns), [_tail_lines], the
    [cmdline] split and [proc_start]. *)

type kind = Regular | Directory | Other

type stat = {
  dev : int;
  ino : int;
  size : int;
  mtime_ns : int;
  mtime : float;  (** [st_mtime]: [sec + nsec * 1e-9], as Python computes it. *)
  kind : kind;
}

val stat : string -> stat option
(** [os.stat] (a link is followed); [None] on [OSError]. *)

val fstat : Unix.file_descr -> stat option

val getmtime : string -> float option
(** [os.path.getmtime]; [None] where Python raises [OSError]. *)

val readlink : string -> string option

val escape : string -> string
(** [glob.escape]. *)

val glob : string -> string list
(** [glob.glob(pattern)] for an absolute pattern, non-recursive, hidden names
    skipped: the names in the order the directories list them. [fnmatch] is
    applied on bytes. *)

type tail
(** The cache of [_tail_lines] (by path, device, inode, size and time). *)

val tail_cache : unit -> tail

val tail_lines : tail -> string -> max_bytes:int -> (string list * float) option
(** [_tail_lines(path, max_bytes)]: the lines of the last [max_bytes] bytes
    (a partial first line dropped), decoded with invalid bytes ignored and
    split as [str.splitlines] does, and [st_mtime]. [None] where Python
    returns [([], 0)]: the file cannot be opened. A file that is not a
    regular file (a FIFO, a device) is [None] here too, where Python would
    open it and block or read it. *)

val first_line_bytes : string -> string option
(** [open(path, "rb").readline()]; [None] on [OSError]. *)

val text_first_line : string -> string option
(** [open(path, encoding="utf-8").readline()] (universal newlines, the line
    ending as ["\n"]); [None] on [OSError] or [UnicodeError] (decoded per
    8192-byte chunk, as Python's text reader does). *)

val text_contents : string -> string option
(** [open(path, encoding="utf-8").read()]; [None] on [OSError] or
    [UnicodeError]. Line ends are translated (universal newlines). *)

val proc_cmdline : int -> string list
(** Linux: [open("/proc/<pid>/cmdline", "rb").read().split(b"\0")[:-1]].
    macOS: the platform command-line observation. [[]] when unavailable. *)

val proc_cwd : int -> string option
(** The process working directory, via procfs on Linux or the macOS platform backend. *)

val clk_tck : unit -> int
(** [os.sysconf("SC_CLK_TCK")]. *)

type start = Started of float | Unknown
(** [proc_start]: a float, or the integer [0] Python returns when unknown. *)

val proc_start : int -> start
(** Epoch seconds, using boot time plus ticks on Linux and the platform's
    microsecond incarnation on macOS. *)
val start_json : start -> Yojson.Safe.t
(** [Started f] as a float, [Unknown] as the integer [0]. *)

val start_value : start -> float
