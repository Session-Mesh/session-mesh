(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The file primitives of the lifecycle stores, as [fsutil.py] and the stores
    of [organize.py] and [respawn.py] use them. Blocking: call them from a
    system thread ([Eio_unix.run_in_systhread]), as server.py calls the stores
    through [asyncio.to_thread]. *)

type read = [ `Missing | `Unreadable | `Text of string ]

val read_text : string -> read
(** [Path.read_text()]: [`Missing] for [FileNotFoundError] only; any other
    [OSError], and text that is not UTF-8 ([UnicodeDecodeError]), is
    [`Unreadable]. *)

val atomic_write : ?mode:int -> ?sync_dir:bool -> string -> string -> (unit, string) result
(** [fsutil.atomic_write(path, text, mode=0o600, sync_dir=...)]: the parent
    created, a unique temporary file [.<name>.*] next to it written, flushed
    and synced, given [mode], renamed over [path]; the temporary file removed
    on failure; with [sync_dir], the directory synced after the rename.
    [Error] carries the [OSError]'s text. *)

val with_flock : string -> (unit -> 'a) -> 'a
(** [organize._locked]'s file part: the parent of the lock file created, the
    lock file opened for append (created as [open(..., "a")] does) and held
    with a BSD [flock] (exclusive) while [f] runs. When the directory or the
    lock file cannot be made ([OSError]: a read-only configuration
    directory), [f] runs without the file lock, as Python does. Released
    however [f] ends. *)

val repr_error : exn -> string
(** An approximation of [repr(exc)] for the log lines ([OSError(13, ...)]). *)
