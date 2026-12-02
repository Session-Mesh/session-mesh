(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** What the listing shows of the idle watcher of [server.py] ([PENDING] and
    [DONE]): the [pending] flag of an [external] row and the listing's
    [moved].

    The owner of [POST /api/adopt] holds the tables and publishes a copy here
    after each change; the listing producer reads the last copy from its system
    thread. A cell nobody publishes to reads as no pending request and no move
    (the front where [server.py] still answers [POST /api/adopt]). *)

type t

val create : unit -> t

val publish : t -> pending:int list -> moved:(int * string) list -> unit
(** [pending]: the external sessions' pids [PENDING] holds; [moved]: [DONE]
    (pid to mesh session name) in insertion order. *)

val pending : t -> int -> bool
(** [t["pid"] in PENDING] *)

val moved : t -> (string * Yojson.Safe.t) list
(** [DONE] as the producer's [moved] provider: [(str(pid), name)]. *)
