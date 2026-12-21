(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The session-request store of server.py ([sessionrequests.Requests]) on
    its own file, [<MESH_CONF_DIR>/session-requests.sqlite3]: the same
    schema, triggers and SQL statements, the same custody checks (a private
    regular file in a private directory, the [-wal] and [-shm] companions
    included), a damaged database set aside as
    [<file>.corrupt-<nanoseconds>] (the three most recent kept), and the
    same restart barrier on open (an in-flight execution becomes
    [execution_unknown], never a second invocation). A database written by
    one server is read by the other.

    The rows are the dicts of [Requests._row], as JSON in the Python's key
    order; the validation of a new request is [Requests.create]'s, with its
    [ValueError] texts. One SQLite transaction ([BEGIN IMMEDIATE]) per call,
    under a mutex (Python's [RLock]).

    Every function blocks (SQLite, the file checks): call it from a system
    thread, as the front does. An SQLite failure other than the ones the
    Python turns into a result raises {!Store_failed} (an uncaught
    [sqlite3.Error]: aiohttp's 500). *)

type json = Yojson.Safe.t

exception Store_failed of string

type t

type open_error =
  | Refused of string
      (** The [ValueError] of a custody check: server.py exits with
          ["session-mesh: refusing to start: <text>"]. *)
  | Unusable of string
      (** An [OperationalError] (locked, unreadable, read-only) or another
          [OSError]: never set aside, the server does not start. *)
  | Held of string
      (** [sessionrequests.StoreOwned]: another process (mesh-web or
          server.py) holds the owner lock [<store>.lock]. Nothing was
          created, set aside or rewritten; the server does not start. *)

val file : Lifecycle_stores.conf_dir -> string
(** [SESSION_REQUESTS_FILE]. *)

val open_store :
  ?clock:(unit -> float) ->
  ?token:(int -> string) ->
  retain_terminal:(string -> bool) ->
  string ->
  (t, open_error) result
(** [Requests(path, retain_terminal=...)]. [clock] is [time.time]; [token n]
    is [secrets.token_urlsafe(n)] (both replaced by the tests).
    [retain_terminal id] protects a terminal row from expiry: it must answer
    [true] when it cannot tell ([_retain_terminal_safely]).
    The store has a single owner: [open_store] first takes a non-blocking
    exclusive flock on [<path>.lock] (created 0600, a symbolic link or a file
    that is not this user's private regular file refused) and holds it until
    [close] or the end of the process, so a crash leaves no stale lock. A
    second opener, in this process or another, gets [Held] before touching the
    database: it never applies the restart barrier below.
    {post} the file exists, private, with the current schema; the in-flight
    rows of an earlier process are [execution_unknown]; the store pruned.
    A database SQLite reports damaged (not an [OperationalError]) is set
    aside once and a new one made. *)

val close : t -> unit
(** Closes the database, then releases the owner lock. *)

val lock_file : string -> string
(** [lock_file path] is the owner lock of the store at [path]: [path ^ ".lock"]. *)

val token_urlsafe : int -> string
(** [secrets.token_urlsafe(n)]: [n] bytes of [/dev/urandom], base64url
    without padding. *)

(** {1 Operations}

    Each is the Python method of the same name; a request id is looked up as
    it arrived (a string that names no row is no row). *)

val create :
  t ->
  source:json ->
  json ->
  enabled_agent:(string -> bool) ->
  resumable:(string -> bool) ->
  ?current_account:string ->
  ?conversation:string ->
  ?yolo_options:(string * string list) ->
  ?switch_binding:json ->
  ?unique_active_switch:bool ->
  unit ->
  (json, string) result
(** [Error] is the [ValueError]'s text; nothing is written then (its
    pruning rolled back with the transaction). *)

val approve_operator_restart : t -> source:json -> resumable:(string -> bool) -> (json, string) result
(** Record a browser-approved restart and exclude a second active restart of
    the same session incarnation in the same transaction. *)

val switch_binding : json -> source:json -> from_account:json -> account:json -> json option
(** [Requests._switch_binding]: [None] for its [ValueError]. *)

val own : t -> string -> json -> json option
val pending : t -> json list
val status : t -> string -> json option

type claim = { request : json; tab_nonce : string; claim_nonce : string; lease_expires_at : json }

val claim_json : claim -> json
(** The dict [Requests.claim] returns, in its key order. *)

val claim : t -> string -> tab_nonce:string -> claim_nonce:string option -> (claim option, string) result
(** [Error] is the [ValueError] of a tab nonce that is not 32 lowercase
    hexadecimal characters. A held lease is renewed (same secret, same
    expiry) only with its tab nonce and its secret, compared in constant
    time. *)

val existing_decision : t -> string -> approve:bool -> claim_nonce:string -> json option

val decide :
  t ->
  string ->
  approve:bool ->
  claim_nonce:string ->
  approved_options:string list option ->
  options_revision:json ->
  (json, [ `Missing | `Lease_lost | `Conflict | `Invalid ]) result
(** [options_revision]: the body's value ([`Null] when absent); an approved
    create needs a string and the options. [Error] names why the decision is
    not recorded: [`Missing], no such request (or a rejection the terminal
    budget evicted at once); [`Lease_lost], the request is not claimed by this
    lease (pending, another nonce, or the lease expired); [`Conflict], a lease
    already decided it, differently or another lease; [`Invalid], the lease is
    held but an approved create lacks its options or its string revision. *)

val approved : t -> json list

val begin_execution : t -> string -> json option
(** The row moved to executing; a create carries [_approved_options]. *)

val record_launch_receipt : t -> string -> json -> bool
(** Preserve the known launch result, with unconfirmed title and folder outcomes, before applying them.
    Startup completes an interrupted titled or placed action with this result. *)

val finish : t -> string -> result:json option -> error:string option -> detail:(string * json) list -> json option

val finish_unknown : t -> string -> error:string -> json option
(** Record a terminal outcome when the action may already have taken effect. *)
