(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The open queue of [opens.py]: the recent requests every page picks up from
    the session list ([OPENS]), with the incarnation each transient command is
    bound to ([_BOARD_OPEN_IDENTITIES], [_BOARD_REFRESH_IDENTITIES],
    [_DEMO_OPEN_IDENTITIES]) kept out of what pages read.

    Mutable, with one owner: the hub's fiber ({!Front_state.Open_record},
    {!Front_state.Open_discard}, {!Front_state.Open_snapshot}). The clock is an
    argument. Every operation mirrors the Python function of the same name,
    including when it prunes; [test/open_queue_probe.exe] runs the same
    sequences as [opens.py] ([tests/front-open-queue-vectors.test.ts]).

    Invariants: at most {!keep} entries after any operation; a transient entry
    always has its incarnation (it is a field of the entry, where Python keeps
    a side table that [_prune] keeps in step); sequence numbers grow by one
    from the clock in milliseconds at {!create}, so a restarted server does
    not reuse a number a page handled. *)

type t

val keep : int
(** [KEEP_OPENS] = 20 *)

val ttl : float
(** [BOARD_OPEN_TTL] = 12 s *)

val create : now:float -> t
(** [_sequence = itertools.count(int(time.time() * 1000))]. *)

(** A transient command: closed, it carries no target, URL or selector. *)
type command =
  | Board_open  (** [record_board_open] *)
  | Board_refresh  (** [record_board_refresh] *)
  | Demo_open of string option  (** [record_demo_scene_open], its [demo_id] *)

val record : t -> now:float -> session:string -> identity:float -> command -> bool
(** [false] when the same command for the same incarnation is still queued
    (for [Demo_open], only without a [demo_id]). *)

val record_document : t -> now:float -> (int -> Yojson.Safe.t) -> unit
(** [api_open]'s append: the entry built from its sequence number. *)

val document_targets : t -> session:string -> string list
(** The targets of the documents opened under [session], in queue order, without pruning
    ([_mtimes]). *)

type family = Board  (** board-open and board-refresh *) | Demo

val discard : t -> now:float -> family -> session:string -> identity:float option -> unit
(** [discard_board_open], [discard_demo_scene_open]: with an [identity], only
    the commands of that incarnation. *)

val control_snapshot : t -> now:float -> Yojson.Safe.t list

val snapshot : t -> now:float -> live:(string * float) list option -> Yojson.Safe.t list
(** [snapshot(live)]: prunes (expired commands; with [live], those of another
    incarnation than the listed one), then the queue as pages read it. *)
