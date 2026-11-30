(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner's read-only inventory of live Mesh sessions, grouped by working
    directory, with the worktree and contextual-diff views of two optional
    external executables: the port of [portfolio.py].

    {b pre} working directories come only from a session-list snapshot; no
    path or session name is read from a client. A {!Cwd.t} is nonempty text
    that a snapshot supplied.
    {b post} the observers run from [<root>/_opam/bin], never from [PATH], with
    one directory argument, closed standard input and error, 256 KiB of output
    and 3 seconds each, at most four at once; an unexpected or oversized output
    is a state ([invalid-output], [unavailable]), never a fact; a diff selector
    is an opaque nonce and a MAC, bound to one session incarnation and one
    directory, valid 60 seconds, from a table of at most 256.
    {b violators} a selector for a directory that was not observed as a
    repository, a forged or expired one, one whose session was replaced. *)

type json = Pyjson.json

val max_directories : int
val max_output_bytes : int
val observer_source : string
val diff_source : string
val diff_selector_ttl : float

module Number : sig
  type t

  val of_json : json -> t option
  (** A finite number that is not a boolean. *)

  val to_json : t -> json
  val to_float : t -> float
end

module Cwd : sig
  type t = private string

  val of_json : json -> t option
  (** A nonempty string. *)
end

module Selector : sig
  type t = private string
  (** [nonce.mac]: exactly one dot. *)

  val of_untrusted : string -> t option
end

(** {1 The inventory} *)

type session = {
  id : string;
  name : string;
  created : Number.t;
  agent_status : string option;
  activity : Number.t option;
}

type directory = { cwd : Cwd.t; sessions : session list; diff_selector : Selector.t option }
(** [sessions] is never empty and sorted by name then creation. *)

type mesh_sessions =
  | Mesh_unavailable
  | Mesh_observed of { directories : directory list; unlocated : session list }

type worktree = { path : string; head : string option; branch : string option; detached : bool; bare : bool }

type observer_result = Observed of worktree list | Not_a_repository | Unavailable | Invalid_output

type worktrees =
  | Not_collected
  | Worktrees_unavailable of { observed_at : float }
  | Worktrees_observed of { observed_at : float; rows : (Cwd.t * observer_result) list }

type inventory = { observed_at : float; mesh_sessions : mesh_sessions; worktrees : worktrees }

val observed_inventory : json -> listed:bool -> observed_at:float -> inventory
(** [listed = false] is an unavailable observation, not an empty inventory.
    A record without a name or a numeric [created] is dropped. *)

val observed_cwds : inventory -> Cwd.t list
(** At most {!max_directories}. *)

val inventory_to_json : inventory -> json

(** {1 The observers} *)

type observer = { installed : bool; run : executable:string -> Cwd.t -> observer_result }
(** [installed] marks the real process runner: when its executable is missing
    the whole view is [unavailable] without one row per directory. A test
    double has [installed = false]. *)

val observer_path : string -> string
val contextual_diff_path : string -> string

val parse_observer_output : string -> observer_result
(** The closed contract of [gitwright-worktree-observe]. *)

type diff_result =
  | Diff_observed of { files : string list; unified : string }
  | Diff_not_a_repository
  | Diff_unavailable
  | Diff_invalid_output
  | Diff_clean
  | Diff_over_limit

val parse_contextual_diff_output : string -> diff_result
(** The closed contract of [gitwright-contextual-diff]: at most 128 files of
    at most 4096 bytes, and no escaped lone surrogate anywhere. *)

val diff_result_to_json : diff_result -> json

val process_observer : mgr:_ Eio_unix.Process.mgr -> clock:_ Eio.Time.clock -> observer
(** The real runner: 3 seconds for the output and 3 for the exit, SIGTERM,
    0.2 s, SIGKILL, 0.2 s on a violated budget. *)

val max_contextual_diff_processes : int
(** 2: the size of the gate a route creates with [Eio.Semaphore.make]. *)

val run_contextual_diff :
  mgr:_ Eio_unix.Process.mgr ->
  clock:_ Eio.Time.clock ->
  gate:Eio.Semaphore.t ->
  executable:string ->
  Cwd.t ->
  diff_result

val collect_worktrees : inventory -> root:string -> observed_at:float -> observer:observer -> inventory
(** Per-directory facts for at most {!max_directories} observed directories,
    four at a time; a failure of one stays its own state. *)

(** {1 Diff selectors} *)

module Store : sig
  type t

  val create : key:string -> random:(int -> string) -> t
  (** [key] is the 32-byte secret of the process; [random n] gives [n] random
      bytes. *)

  val attach : t -> inventory -> now:float -> inventory
  (** A selector on each directory that was observed as a repository,
      bound to its first session; expired selectors are dropped and the
      oldest beyond 256. *)

  val revalidate : t -> string -> live:json -> now:float -> Cwd.t option
  (** The directory of a selector whose MAC and time hold and whose session
      incarnation and directory are still in the live list; [None] otherwise
      (the route answers 404 and says nothing more). *)

  val resolve : t -> string -> now:float -> (string * json * Cwd.t) option
  (** The binding (name, created, directory) of a valid selector. *)
end

type diff_route = Diff_not_found | Diff_run of Cwd.t

val diff_route : Store.t -> has_query:bool -> live:json option -> selector:string -> now:float -> diff_route
(** [api_portfolio_diff] up to the process: a query string, an unreadable
    live list, or an invalid selector is {!Diff_not_found}. *)
