(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

external monotonic : unit -> float = "mesh_session_cli_monotonic"
external winsize : Unix.file_descr -> int * int = "mesh_session_cli_winsize"

type saved = string

external raw : Unix.file_descr -> saved = "mesh_session_cli_raw"

external restore_raw : Unix.file_descr -> saved -> unit
  = "mesh_session_cli_restore"

external flock : Unix.file_descr -> unit = "mesh_session_cli_flock"

let size fd = try Some (winsize fd) with Unix.Unix_error _ -> None
let make_raw = raw
let restore = restore_raw
let lock_exclusive = flock
