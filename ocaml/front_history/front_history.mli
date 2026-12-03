(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner of the History index in the front: what [server.py] keeps for
    the History routes (the index of [history.py], its [history.json] cache,
    the [mesh-history] database of [history_db.py], the scan future
    [_hist_scan] with [_hist_degraded], the literal search process
    [_search["proc"]] and the OpenCode store search [_search["store_cancel"]]).

    {b Ownership.} One value of {!t} holds the index and the database layer.
    They are read and written only under its guard ({!Mesh_history_index.guard},
    a mutex), and only from system threads: every {!request} runs in a system
    thread ([HISTORY_READS]), the scan in another one ([HISTORY_POOL]), the
    store search in a third ([HISTORY_STORE_SEARCH]). A scan releases the guard
    between two steps and reads OpenCode's store without it.

    {b Deviation} (timing): a read waits for the step of the scan that holds
    the guard: one transcript's parse and database write, or the database step
    at the end of a scan. In [history.py] a reader waits only for one [_put],
    and a database read gives up after 0.25 s and answers from the index. So
    while a scan's database step runs, [GET /api/history] answers when it ends
    (with the same [indexing] flag), where [server.py] answers at once.

    {b Requests.} [type _ request] is closed and indexed by its answer; {!call}
    runs one to its end under the guard.

    {b Lifecycle.} {!create} opens nothing; {!start} attaches the scans to a
    switch and starts the first one ([start_history]); {!shutdown} stops a
    running scan, writes the cache if it is dirty and closes the database
    ([stop_history]). After {!shutdown}, {!call} and {!scan} raise
    {!Shut_down}. *)

(** {1 Identifiers} *)

module Sid : sig
  type t
  (** A conversation id that matches [SID_RE] ([^[0-9A-Za-z][0-9A-Za-z_-]{7,63}$]):
      it never starts with a dash, so it is never an option in an argv. *)

  val of_string : string -> t option
  val to_string : t -> string
end

type agent = Mesh_history_state.Agent.t

(** {1 Configuration} *)

type backends = {
  env : Mesh_history_index.env;
  opencode : Mesh_history_index.opencode;
      (** the OpenCode store, or {!Mesh_history_index.no_opencode} *)
  oc_texts :
    kind:Mesh_history_state.oc_kind ->
    sid:string ->
    after:int ->
    upto:int ->
    (string * string) list option;
      (** what the database layer stores of an OpenCode conversation *)
  codex_titles : db:string -> ((string * string) list, unit) result;
  database : (module Mesh_history_db_sync.TRANSPORT) option;
      (** [None]: no database ([history_db] without a helper) *)
}

val real_database : env:Mesh_history_index.env -> (module Mesh_history_db_sync.TRANSPORT)
(** {!History_db_local} on [history.sqlite] beside the cache. *)

(** {1 The owner} *)

type t

exception Shut_down

val create : backends -> t

val start : sw:Eio.Switch.t -> clock:_ Eio.Time.clock -> t -> unit
(** The first scan starts at once. Called once. Before it, {!scan} and
    {!literal_search} raise {!Shut_down}. *)

val shutdown : t -> unit
(** Idempotent. Waits for the running scan to stop (it stops at the next
    transcript). *)

(** {1 The scan} *)

type scan
(** One run of [history.refresh] ([_guarded_refresh]): a scan that raises is
    logged with its type only, sets {!degraded} and keeps the last index. *)

val scan : t -> scan
(** [history_scan()]: the running scan, or a new one when none runs. *)

val scan_done : scan -> bool

val await_scan : t -> scan -> timeout:float -> [ `Done | `Timed_out ]
(** [asyncio.wait_for(asyncio.shield(scan), timeout)]: the scan goes on after a
    timeout. *)

(** {1 Requests} *)

type status = {
  gen : int;  (** [history.gen] *)
  degraded : bool;  (** [_hist_degraded["on"] or history.scan_degraded()] *)
  skipped : int;  (** [history.skipped_count()] *)
}

type delete_error = Mesh_history_index.delete_error =
  | Not_found
  | Unsupported
  | Busy
  | Io of string

type raised = Raised of string
(** An exception a request raised, by the name of its constructor (what
    [server.py] logs: [type(e).__name__]). *)

type _ request =
  | Status : status request
  | Listing :
      int option
      -> (Yojson.Safe.t list * Yojson.Safe.t list * bool, raised) result request
      (** [history.listing(since)]: [(items, gone, full)], or what it raised *)
  | Detail : agent * Sid.t -> Yojson.Safe.t option request
      (** [history.detail] *)
  | Delete : agent * Sid.t -> (unit, delete_error) result request
      (** [history.delete] *)
  | Db_search : string -> string list option request
      (** [history.db_search] *)
  | Search_argv : string -> string list option request
  | Search_ids : string list -> string list request
  | Newest_for : {
      agent : agent;
      cwd : string;
      since : float;
      exclude : string list;
    }
      -> string option request
      (** [history.newest_for], for the session listing's identity *)
  | Set_account_roots : (agent * string) list -> bool request
      (** [history.set_account_roots]: [true] when the set changed *)
  | Holders : agent * Sid.t -> string list request
      (** [history.holders]: the transcripts that hold the conversation,
          sorted *)
  | Account_detail : agent * Sid.t * string -> (string * string) option request
      (** [history.account_detail]: [(cwd, path)] read from the transcript in
          the account folder *)

val call : t -> 'a request -> 'a
(** Runs the request in a system thread under the guard. *)

val call_here : t -> 'a request -> 'a
(** {!call} in the calling thread, for a caller already on a system thread
    (the session listing's [_apply_history_identity]). *)

(** {1 Searches} *)

val search_store : t -> string -> string list
(** [_search_store]: OpenCode's store search, one at a time; a newer search
    cancels the one running and one still queued returns at once. *)

type literal_error =
  | Timed_out  (** [HTTPGatewayTimeout(text="Search took too long")] *)
  | Replaced  (** [HTTPConflict(text="Search replaced by a newer one")] *)

val search_timeout : float
(** [SEARCH_TIMEOUT]: 60 s. *)

val literal_search :
  t ->
  mgr:_ Eio.Process.mgr ->
  string list ->
  (string list, literal_error) result
(** [_literal_search]: the paths [rg] (or [grep]) lists; a newer search kills
    the process of the one running, which then answers [Replaced]. Output
    bytes that are not UTF-8 stay as they are (Python decodes them with
    [surrogateescape] and the paths it compares are encoded back). *)
