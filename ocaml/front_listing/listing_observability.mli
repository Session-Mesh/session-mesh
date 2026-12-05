(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [observability.py]: current-only, privacy-preserving local resource
    observation. {!enrich} adds a closed [metrics] object to every row of a
    management listing and an [observability] object to the listing; nothing is
    persisted, and no process identity, argv or content reaches the result.

    Every effect (the process table, the association of a session with its
    agent, the /proc reads, the clocks) is an argument of {!create}, so the
    tests replace them; {!Proc} holds the real Linux ones. *)

val sample_every_seconds : int
(** 10 *)

val max_tracked_identities : int
(** 200 *)

val recognized_agents : string list
(** ["claude"; "codex"] *)

(** {1 The closed metric shape} *)

type observed_state = Reported | Derived
type absent_state = Unavailable | Unknown

type source =
  | Management_lifecycle
  | Procfs_stat
  | Procfs_statm
  | No_approved_adapter
  | Not_current_mesh_agent
  | Not_recognized_agent

type reason =
  | First_sample
  | Not_live
  | Not_collected
  | Procfs_unavailable
  | Association_changed
  | Sampling_capacity
  | No_lifecycle_window

type num =
  | Int of int
  | Float of float
      (** A JSON number as Python holds it: an [int] stays [Int], a [float]
          stays [Float]. *)

type window = { start : num; end_ : num }

type metric = private
  | Observed of {
      state : observed_state;
      source : source;
      value : num;
      observed_at : num;
      window : window;
    }  (** every number finite *)
  | Absent of {
      state : absent_state;
      source : source;
      observed_at : num option;
      reason : reason;
    }

val metric_to_json : metric -> Yojson.Safe.t
(** [{"state", "source", "value", "observed_at", "window", "reason"}], in this
    order. *)

(** {1 Effects} *)

type reading = {
  sid : int;
  start_ticks : int;
  cpu_ticks : int;
  rss_bytes : int;
}
(** [_read_process]: one /proc sample of a process. *)

val comm_only_session_agent :
  Mesh_discover.Process_table.t -> int -> (int * string) option
(** [_comm_only_session_agent]: the Claude or Codex process of the session whose
    leader is this pid, found by [comm] alone (argv is never read): the
    outermost one (its parent is not a recognised agent of the same session),
    those of the leader's foreground group first, then the lowest pid. *)

val memoized_session_agent :
  unit -> Mesh_discover.Process_table.t -> int -> (int * string) option
(** {!comm_only_session_agent} with the session index of the last table it saw
    kept (by physical equality: a table is immutable), as Python keeps it during
    one [enrich]. One per collector. *)

(** The real Linux effects. *)
module Proc : sig
  val snapshot : unit -> Mesh_discover.Process_table.t option
  (** [discover.snapshot()] on Linux: every [/proc/<pid>/stat]; a process gone
      meanwhile is skipped. [None] when [/proc] cannot be listed or a stat line
      is malformed (Python's [snapshot] then raises, which [enrich] catches).
      Outside Linux, pass the PTY host's table instead. *)

  val read_process : int -> reading option
  (** [_read_process]: stat, statm, stat again; [None] unless both stats parse
      (as strict UTF-8) and agree on the session and the start ticks. *)

  val read_start_ticks : int -> int option
  (** [_read_start_ticks] *)

  val read_process_at :
    root:string -> page_size:(unit -> int option) -> int -> reading option
  (** {!read_process} over [<root>/<pid>/] instead of [/proc/<pid>/], with the
      page size given: for the recorded vectors of the tests. *)

  val read_start_ticks_at : root:string -> int -> int option
  (** {!read_start_ticks} over [<root>/<pid>/stat]. *)

  val page_size : unit -> int option
  (** [os.sysconf("SC_PAGE_SIZE")], read from [AT_PAGESZ] of [/proc/self/auxv].
  *)

  val clock_ticks : unit -> int option
  (** [_clock_ticks] ([os.sysconf("SC_CLK_TCK")]), read from [AT_CLKTCK] of
      [/proc/self/auxv]; [None] unless positive. *)
end

(** {1 The collector} *)

type t
(** [Collector]: the baselines and the latest sample of each tracked identity,
    in memory only, behind a mutex. *)

val create :
  process_snapshot:(unit -> Mesh_discover.Process_table.t option) ->
  association:(Mesh_discover.Process_table.t -> int -> (int * string) option) ->
  read_process:(int -> reading option) ->
  read_start_ticks:(int -> int option) ->
  clock_ticks:(unit -> int option) ->
  wall:(unit -> float) ->
  mono:(unit -> float) ->
  t
(** [process_snapshot] answers [None] where Python's raises. [wall] is
    [time.time], [mono] [time.monotonic], used when {!enrich} is given no time.
*)

val create_real : mono:(unit -> float) -> t
(** {!Proc}, {!memoized_session_agent} and [Unix.gettimeofday]. *)

val reset_for_tests : t -> unit

val enrich :
  t ->
  raw:Yojson.Safe.t list ->
  management:Yojson.Safe.t ->
  listed:bool ->
  now:float option ->
  monotonic:float option ->
  Yojson.Safe.t
(** [Collector.enrich]: the management object (a non-object counts as [{}]) with
    [sessions] replaced by its rows, each with [metrics] set, and
    [observability] set; a key already present keeps its place. [raw] is the PTY
    host's session list. A time that is not finite counts as absent. Raises
    [Invalid_argument] where Python raises [ValueError]: a lifecycle duration
    that overflows to an infinite float. *)
