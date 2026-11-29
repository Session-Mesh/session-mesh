(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [stat] with the modification time to the nanosecond ([st_mtime_ns]), which
    aiohttp's [ETag] needs and [Unix.stat] rounds to a float. *)

type kind = Regular | Directory | Other

type t = {
  kind : kind;
  size : int;
  mtime_sec : int;
  mtime_nsec : int;  (** 0 to 999 999 999 *)
}

val stat : string -> t
(** Follows symbolic links. Raises [Unix.Unix_error]. *)

val lstat : string -> t
val fstat : Unix.file_descr -> t

val mtime_ns : t -> int
(** [st_mtime_ns]. *)

val mtime_after : t -> int -> bool
(** [st_mtime > seconds], the float comparison aiohttp makes, exactly. *)

val raise_nofile : unit -> int
(** Raise the soft limit on open descriptors to the hard one (at most 65536);
    the soft limit now in force. *)
