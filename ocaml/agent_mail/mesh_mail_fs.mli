(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Small file helpers shared by the mail stores. *)

val mkdir_p : string -> unit
(** Missing directories are created 0700. *)

val read_all : string -> [ `Missing | `Unreadable | `Contents of string ]

val write_atomic : ?sync_dir:bool -> string -> string -> unit
(** Unique temporary file next to the target, fsync, chmod 0600, rename; the
    directory is fsynced too with [~sync_dir:true]. Raises [Unix_error]. *)
