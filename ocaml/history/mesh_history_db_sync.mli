(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The database layer of the History index ([history_db.py]): keeps the
    [mesh-history] database in step with the index (records and text chunks,
    with the stored cursors that make a restart resume where it stopped), and
    reads listings, details and searches from it once it mirrors the index.

    The layer talks to the database through a {!TRANSPORT}: one request object
    in, one reply object out, as the [mesh-history] protocol
    ({!Mesh_history_protocol}) defines them. A test double, an in-process
    transport over {!Mesh_history_protocol.handle_line}, or a child process are
    all transports; this library starts no process.

    It reads the index only through {!Mesh_history_index.view}, and the index
    reaches it only through the {!Mesh_history_index.mirror} built by
    {!Make.mirror}: neither depends on the other (the Python modules import each
    other).

    The pieces of [history_db.py] that belong to a child process (the pipe with
    its non-blocking writes, the late replies of abandoned reads, the executable
    lookup) are the business of a transport. *)

module type TRANSPORT = sig
  type t

  type failure =
    | Timeout  (** No answer in time: the helper is stopped. *)
    | Read_timeout
        (** A read not answered in time: the helper keeps running. *)
    | Eof  (** The helper went away. *)
    | Io of string
    | Bad_reply  (** The reply is not a JSON object. *)

  val start : unit -> [ `No_helper | `Cannot_start of string | `Started of t ]
  (** [`No_helper]: nothing to start (the executable is not installed, or the
      database is disabled): not asked again for five minutes. *)

  val alive : t -> bool

  val exchange :
    t ->
    timeout:float ->
    read:bool ->
    Yojson.Safe.t ->
    (Yojson.Safe.t, failure) result

  val stop : t -> unit
  (** Kill and reap the helper. *)

  val shutdown : t -> unit
  (** Close its input and wait for it to exit (at the end of the process). *)
end

type config = {
  view : Mesh_history_index.view;
  mono : unit -> float;
  now : unit -> float;
  log : string -> unit;
  oc_texts :
    kind:Mesh_history_state.oc_kind ->
    sid:string ->
    after:int ->
    upto:int ->
    (string * string) list option;
      (** The (role, text) pairs of the OpenCode messages with
          [after < rowid <= upto]; [None] when the store cannot be read. *)
}

val db_timeout : float
val db_read_timeout : float
val db_retry : float
val db_refused_retry : float
val db_batch : int
val db_piece : int

val searchable : string -> bool
(** [history_db._searchable]. *)

val pieces : string -> string list
(** [history_db._pieces]: the text cut into chunks of at most {!db_piece}
    characters, at a space or newline when there is one in the second half. *)

val chunks_of_line :
  Mesh_history_state.Agent.t -> Yojson.Safe.t -> (string * string) list
(** The [(role, text)] pairs [history_db._EXTRACTORS] takes from one line of the
    agent's transcript ([[]] for an agent without an extractor).
    @raise Mesh_history_py.Bad_line *)

val purge_quarantined : string -> unit
(** [_purge_quarantined base]: keep the newest [base.corrupt-<stamp>] set. *)

module Make (T : TRANSPORT) : sig
  type t

  val create : config -> t
  val mirror : t -> Mesh_history_index.mirror

  type synced =
    | Synced
    | Failed
    | Refused  (** [True], [False], [None] of [sync_one]. *)

  val sync_one : t -> string -> Mesh_history_state.entry -> synced
  val reconcile : t -> wait:float option -> bool
  val finish : t -> unit
  val close : t -> unit
  val ready : t -> bool
  val live : t -> bool
  val stats : t -> Yojson.Safe.t
end
