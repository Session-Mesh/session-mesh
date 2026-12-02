(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The writes of [pending.json], one at a time.

    [server.py]'s [save_pending] is synchronous: the table it writes is the
    one in memory at the write, and two writes never overlap. Here the write
    runs in a system thread while other fibres go on, so each save holds one
    mutex across the snapshot of the table and its write: a save that starts
    later takes its snapshot after the earlier write ended, and the file always
    ends with the newest table. *)

type t

val create : write:(string -> (unit, string) result) -> t
(** [write]: the whole file's text, written atomically (it may block the
    calling fibre, as a system-thread call does). *)

val save : t -> snapshot:(unit -> string) -> (unit, string) result
(** Takes the mutex, then [snapshot ()], then [write]. *)
