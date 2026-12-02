(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The ends of a session and of a restore offer: [POST /api/kill/{name}]
    (server.py [api_kill]) and [POST /api/restore/discard]
    ([api_restore_discard]), the libraries of [g7b] ({!G7b_session.Make_routes},
    {!G7b_restore.Make}) on the front's real effects:

    - the PTY host and the files of {!Front_lifecycle} (the recovery snapshot,
      the conversation-name registry), in a system thread as
      [asyncio.to_thread];
    - the board store ([board.json], {!Board_protocol}), as [board.remove];
    - the state hub ({!Front_state}): the board signals ([SIGNALS]) and the open
      queue ([opens.py]) it owns;
    - the listing producer's [_describe_with_hooks], which a kill runs before
      the stop so the conversation names it observes are not lost.

    Both run beside the native listing producer only (they need its hub and
    describer): the locks they take are the process's ({!App_locks},
    {!Process_locks}), the producer's too. *)

type json = Yojson.Safe.t

type listing = {
  hub : Front_state.t;
  describe : prune:bool -> json list -> json list;
      (** [_describe_with_hooks(listed, prune)]: the described mesh rows *)
}

type board_error = Not_live | Conflict | Value of string | Storage of string

val board_request :
  Lifecycle_stores.conf_dir -> op:string -> (string * json) list -> (json, board_error) result
(** [board._request(op, **fields)] on [<conf_dir>/board.json]: the [result] of the
    store's reply. [fields] are written as given (numbers already {!board_number}). Blocks. *)

val board_number : json -> json
(** [board._number]: a finite number as it is, anything else [null]. *)

val board_remove :
  Lifecycle_stores.conf_dir -> name:string -> created:json -> (unit, board_error) result
(** [board.remove(name, created)] on [<conf_dir>/board.json]: a reply the
    protocol does not know, or a store that cannot be reached, is
    [Storage "Whiteboard storage unavailable"]. Blocks. *)

val kill : Front_lifecycle.t -> listing -> name:string -> body:string -> G7b_body.reply G7b_error.r
(** [api_kill]: only the incarnation [created] of [body] is stopped
    ([kill_if]); before it, the conversation names of the described sessions
    are observed; after a confirmed stop, whatever the outcome of the
    conversation's close, the session is forgotten by the snapshot, its board,
    its board hint and its queued board and demo opens. [body]: at most
    {!G7b_body.body_max} + 1 bytes. *)

val discard : Front_lifecycle.t -> listing -> body:string -> G7b_body.reply G7b_error.r
(** [api_restore_discard]: under the organisation lock, the offers named
    read then dropped from the snapshot; then for each one that existed, its
    board, its board hint and its queued board opens forgotten. *)

(** {1 The effects shared with the restore ([G7b_restore.ENV])} *)

val forget_board : Lifecycle_stores.conf_dir -> string -> json -> unit G7b_error.r
(** [_forget_board(name, created)]: a store that fails is logged, [Ok ()]. *)

val lost_entry : Lifecycle_stores.conf_dir -> string -> json option G7b_error.r
(** [respawn.lost_entry(name)], in a system thread. *)

val drop_lost : Lifecycle_stores.conf_dir -> string list -> required:bool -> unit G7b_error.r
(** [respawn.drop_lost(names, required=...)]. *)

val purge_board : listing -> string -> unit
(** [_purge_board_signal(name)], [_purge_board_open(name)]. *)

val with_lock : [ `Restore | `Organisation ] -> (unit -> 'a G7b_error.r) -> 'a G7b_error.r
(** [app["restore_lock"]], [app["organisation_lock"]]: the process's ({!App_locks}). *)

(** {1 On any host} *)

val kill_on :
  (module G7b_host.HOST) -> Lifecycle_stores.conf_dir -> listing -> name:string -> body:string ->
  G7b_body.reply G7b_error.r
(** {!kill} on this host and configuration directory (the tests' scripted host). *)

val discard_on :
  (module G7b_host.HOST) -> Lifecycle_stores.conf_dir -> listing -> body:string -> G7b_body.reply G7b_error.r
