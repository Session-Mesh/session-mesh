(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The few system calls the clients need that the OCaml standard library lacks
    (see [session_cli_stubs.c]). *)

val monotonic : unit -> float
(** Seconds on the monotonic clock. *)

val size : Unix.file_descr -> (int * int) option
(** [(rows, columns)] of the terminal behind a descriptor
    ([os.get_terminal_size]); [None] when it has none. *)

type saved
(** The attributes of a terminal before {!make_raw}. *)

val make_raw : Unix.file_descr -> saved
(** [tty.setraw]. Raises [Unix.Unix_error] when the descriptor is not a
    terminal. *)

val restore : Unix.file_descr -> saved -> unit
(** [tcsetattr(TCSADRAIN)] of the saved attributes. *)

val lock_exclusive : Unix.file_descr -> unit
(** Blocks for [flock(LOCK_EX)] on the descriptor; closing it releases the lock.
*)
