(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The in-memory History index ([history.py]): scan of the agents' transcripts,
    incremental parse, generations, listing and detail, delete, and the literal
    search over the transcripts.

    {b Dependency order.} The database layer ([history_db.py]) reads the index
    and the index feeds the database: here the index depends on neither. It
    calls the database through a {!mirror}, a record of functions the owner of
    both builds ({!Mesh_history_db_sync} provides one), and the database layer
    reads the index through {!view}.

    {b Concurrency.} A value of {!t} is used by one fibre or thread at a time
    (the Python module holds locks; the callers serialise instead). The stop
    request ({!request_stop}) is the exception: it may come from another domain.
    No function here waits on the network. *)

open Mesh_history_state

type env = {
  home : string;
  claude : string;  (** [~/.claude] *)
  codex : string;  (** [~/.codex] *)
  cache_file : string;  (** [history.json] *)
  conf_dir : string;
  getenv : string -> string option;  (** an empty value counts as unset. *)
  now : unit -> float;  (** [time.time] *)
  now_ns : unit -> int;  (** [time.time_ns] *)
  mono : unit -> float;  (** [time.monotonic] *)
  rand : unit -> int;  (** a random non-negative integer of at least 60 bits *)
  which : string -> bool;  (** [shutil.which] *)
  log : string -> unit;
}

val env_of_process : unit -> env
(** [HOME], [MESH_CONF_DIR], [MESH_CACHE_DIR] as [meshpaths] reads them.
    @raise Invalid_argument
      when [MESH_CONF_DIR] or [MESH_CACHE_DIR] is set to a relative path. *)

type mirror = {
  sync_one : string -> entry -> unit;  (** [sync_one_safe]; never raises. *)
  finish : unit -> unit;
  reconcile : wait:float option -> bool;
  close : unit -> unit;
  unready : unit -> unit;
      (** the index changed: the database no longer mirrors it. *)
  listing :
    since:int option -> (Yojson.Safe.t list * Yojson.Safe.t list * bool) option;
  detail : Agent.t -> string -> Yojson.Safe.t option;
  search : string -> int -> string list option;
  stats : unit -> Yojson.Safe.t;
}

val no_mirror : mirror
(** The adapter of a build without the database: every read answers [None]. *)

type opencode = {
  oc_sync :
    now:float ->
    known:(string * entry) list ->
    broken:(string, Stamp.t) Hashtbl.t ->
    seen:(string, unit) Hashtbl.t ->
    put:(string -> entry -> unit) ->
    rand:(unit -> int) ->
    bool;
  oc_search :
    string -> cancelled:(unit -> bool) -> known:(string -> bool) -> string list;
}

val no_opencode : opencode
(** An index that holds no OpenCode conversation. *)

val opencode_of_store : (module Mesh_history_opencode.STORE) -> opencode

type t

type guard = { locked : 'a. (unit -> 'a) -> 'a }
(** Mutual exclusion around the index's state, for an owner that reads the
    index from one thread while another scans it. *)

val unguarded : guard
(** [locked f] is [f ()]: one user at a time, by the caller's own discipline. *)

val create :
  ?mirror:mirror ->
  ?opencode:opencode ->
  ?codex_titles:(db:string -> ((string * string) list, unit) result) ->
  ?guard:guard ->
  env ->
  t
(** [codex_titles ~db] gives the [(id, title)] rows of a codex state database
    whose title is not empty, [Error ()] when it cannot be read (default: always
    [Error]: no codex titles). *)

val refresh : t -> bool
(** [history.refresh]: scan; [true] when anything changed. Every step is
    isolated; a step that raises is counted and the scan goes on.

    {b Guard.} Each step (one transcript, the drops, the titles, the
    database, the cache save) runs under [guard.locked], and the guard is
    released between two steps: another thread that takes the same guard
    reads the index between two transcripts. The OpenCode store is read
    without the guard; each of its puts takes it, as [_oc_sync] takes
    [_lock]. A step holds the guard for its whole run, where [history.py]
    holds [_lock] only for each [_put]: a reader waits for the parse and the
    database write of one transcript, and for the database step at the end
    of a scan ([history_db]'s readers give up on a busy helper after 0.25 s
    and answer from the index). The caller must not hold the guard. *)

val request_stop : t -> unit
val clear_stop : t -> unit

val flush : t -> unit
(** Stop a scan, write the cache if it is dirty, close the mirror. *)

val gen : t -> int
val scan_degraded : t -> bool
val skipped_count : t -> int
val failed_file_count : t -> int

val listing :
  t -> since:int option -> Yojson.Safe.t list * Yojson.Safe.t list * bool
(** [(items, gone, full)] of [history.listing]; items newest first, each the
    JSON object of the Python dictionary. *)

val detail : t -> Agent.t -> string -> Yojson.Safe.t option
val find : t -> Agent.t -> string -> (string * state) option
val holders : t -> Agent.t * string option -> string list

val set_account_roots : t -> (Agent.t * string) list -> bool
(** [history.set_account_roots]: also read the transcripts kept in these
    folders (the config folders of the native account profiles; only Claude
    and Codex, absolute folders), by the next scan and by the search. [true]
    when the set changed. *)

val account_detail :
  t -> Agent.t -> string -> root:string -> (string * string) option
(** [history.account_detail]: [(cwd, path)] of conversation [sid] read from
    the transcript itself in the account folder [root], not from the index;
    [None] when the folder holds no such transcript or its content does not
    name that conversation. The index is not touched. [sid] must be a
    {!Front_history.Sid.t}'s text (no wildcard). *)

val newest_for :
  t ->
  Agent.t ->
  cwd:string ->
  since:float ->
  exclude:string list ->
  string option

type delete_error =
  | Not_found
      (** [LookupError]: not indexed, an id that is not a plain one, or already
          gone. *)
  | Unsupported
      (** [history.Unsupported]: Mesh does not delete this agent's
          conversations. *)
  | Busy  (** [history.Busy]: written to in the last two minutes. *)
  | Io of string  (** Any other system error, with its message. *)

val quiet_seconds : float
(** 120. *)

val delete : t -> Agent.t -> string -> (unit, delete_error) result
(** [history.delete]. The id is checked against [[0-9A-Za-z][0-9A-Za-z-]*]
    before it names anything on disk. *)

val search_argv : t -> string -> string list option
(** [history.search_argv]: the [rg] or [grep] command that lists the transcripts
    mentioning the text, [None] for an empty or multi-line text or when no
    transcript directory exists. The caller runs it. *)

val search_ids : t -> string list -> string list
(** [history.search_ids]: ["agent:id"] of the indexed transcripts among the
    paths (a [transcript_full.jsonl] hit counts for its sibling, a Vibe chunk
    for its [meta.json]). *)

val search_opencode : t -> string -> cancelled:(unit -> bool) -> string list
(** [history.search_db]. Takes the guard for each lookup of a known
    conversation: the caller must not hold it (the store search may take 20 s). *)

val db_search : t -> string -> string list option
val db_stats : t -> Yojson.Safe.t

type view = {
  v_gen : unit -> int;
  v_paths : unit -> string list;  (** [set(_files)] *)
  v_entry : string -> entry option;
  v_holders : Agent.t * string option -> string list;
  v_is_key : Agent.t * string -> bool;
  v_stopped : unit -> bool;
  v_skipped : unit -> int;
  v_cache_dir : string;  (** where [history.sqlite] lives *)
}
(** What the database layer reads of the index. *)

val view : t -> view

val set_mirror : t -> mirror -> unit
(** Install the mirror after both sides exist (the database layer needs the
    {!view}, the index needs the mirror). *)

val merge_search :
  ranked:string list -> found:string list -> stored:string list -> string list
(** [api_history_search]'s merge: each id once, at its best place. *)

val parse_search_output : string -> string list
(** The paths a [rg -l] / [grep -l] output lists ([_literal_search]'s
    [splitlines]). *)

val search_guard : string -> string option
(** The query as [api_history_search] reads it ([strip]), [None] when shorter
    than three characters or multi-line. *)
