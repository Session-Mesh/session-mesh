(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The idle watcher of [server.py] ("resume when idle"): a terminal session
    that the owner asked to move into the mesh once its agent is idle
    ([api_adopt] mode [when-idle]) is restarted by a loop that polls the
    session listing every 5 s and acts after two idle polls in a row.

    {b Ownership.} One fiber, the {e owner}, holds every mutable value:
    [PENDING] (the requests, in [pending.json]), [DONE] (the moves made, for
    the listing's [moved]), the idle streaks of the loop, and [RESUMING] (the
    agent pids a restart is running for). Others send a {!request} and wait for
    its typed answer. The owner's only I/O is the atomic write of
    [pending.json] (a small local file, as [save_pending] on the event loop);
    it never calls the listing or a restart. The loop ({!start}) reads the
    listing and runs the restarts in its own fiber, outside the owner.

    {b Lifecycle.} {!create} reads nothing; {!start} loads [pending.json]
    ([load_pending]) then forks the owner and the loop; {!shutdown} stops both.
    A request before {!start} or after {!shutdown} raises {!Shut_down}. *)

(** A process id: an integer, never a boolean (Python's
    [isinstance(pid, int) and not isinstance(pid, bool)]). *)
module Pid : sig
  type t

  val of_int : int -> t
  val of_json : Yojson.Safe.t -> t option
  (** [Some] for a JSON integer only ([`Int]); [None] for a boolean, a float,
      a string, a big literal. *)

  val to_int : t -> int
  val equal : t -> t -> bool
end

(** An agent kind as the listing names it. Closed: the watcher's decisions
    match every constructor. *)
module Agent_kind : sig
  type t =
    | Claude
    | Codex
    | Opencode
    | Pi
    | Copilot
    | Gemini
    | Agy
    | Vibe
    | Unknown of string

  val of_string : string -> t
  val to_string : t -> string

  val idle_observable : t -> bool
  (** [IDLE_OBSERVABLE]: Claude, Codex, OpenCode. *)
end

type agent = {
  agent_pid : Pid.t;
  kind : Agent_kind.t;
  status : string option;
  updated : float option;  (** a number; [None] when absent or not a number *)
}

(** A row of the listing's [external] (a terminal session outside the mesh). *)
type target = { pid : Pid.t; agent : agent option }

val target_of_json : Yojson.Safe.t -> target option
(** The fields the watcher reads of an [external] row: [pid], and [agent] with
    its [pid], [type], [status] and [updated]. [None] when the row has no
    integer [pid]; [agent] is [None] when it is [null], absent or without an
    integer [pid] and a [type]. *)

val codex_quiet : float
(** [CODEX_QUIET]: 90 seconds without a write. *)

val looks_idle : now:float -> agent -> bool
(** [looks_idle]: Claude when its status is [idle] or [waiting]; Codex, and
    OpenCode with the status [idle], when [updated] is not zero and older than
    {!codex_quiet}; never another kind. *)

val looks_idle_with_registry : registry:Client_registry.t -> now:float -> agent -> bool
(** Apply the registered client's activity policy, including extension clients. *)

(** Why a restart failed ([web.HTTPException] in [_watch_one]). *)
type resume_error =
  | Transient of string
      (** [HTTPServiceUnavailable], or a text holding ["already in progress"]:
          the request is kept. *)
  | Lasting of string  (** any other refusal: the request is dropped. *)

val resume_error_of : status:int -> string -> resume_error
(** The classification [_watch_one] makes of an exception's status and text. *)

type effects = {
  wall : unit -> float;  (** [time.time()] *)
  sleep : float -> unit;
  sessions : unit -> (target list, string) result;
      (** the listing's [external] rows ([sessions(...)]); [Error] carries
          the text of the exception, logged as ["watcher: <text>"]. *)
  resume_target : target -> (string, resume_error) result;
      (** [resume_target]: the mesh session name. Runs in the loop's fiber. *)
  pending_file : string;  (** [CONF_DIR / "pending.json"] *)
  log : string -> unit;
}

(** {1 Requests} *)

(** [api_adopt]'s refusals of mode [when-idle], each a 400 with its text. *)
type refusal =
  | No_agent  (** ["No recognized agent in this session"] *)
  | Pi_not_reliable
      (** ["Pi does not report a reliable idle state; manual restart only"] *)
  | Not_observable
      (** ["This agent does not report a reliable idle state; manual restart
          only"] *)

val refusal_text : refusal -> string

(** What one poll of one pending pid decided ([_watch_one] up to the restart). *)
type poll =
  | Cancelled  (** not pending any more *)
  | Dropped  (** its agent exited, changed, or is not observable *)
  | Waiting  (** fewer than two idle polls in a row *)
  | Resume  (** two idle polls: the loop restarts it *)
  | Failed of string
      (** the stored request cannot be read (a [pending.json] value without an
          integer [agent_pid]): dropped, as [idle_watcher] drops a pid whose
          poll raised, with this text in its log line *)

type _ request =
  | When_idle : target -> (unit, refusal) result request
      (** mode [when-idle]: [PENDING[pid] = {"since": now, "agent_pid": ...}]
          and the file written; the refusals first, in [api_adopt]'s order. *)
  | Cancel : Pid.t -> unit request  (** mode [cancel]: pop, then write. *)
  | Resumed_by_hand : Pid.t -> unit request
      (** after mode [resume] succeeded: pop, and write only when it was
          pending. *)
  | Pending_pids : Pid.t list request
      (** [PENDING]'s pids in insertion order (the listing's [pending]). *)
  | Moved : (Pid.t * string) list request
      (** [DONE] in insertion order (the listing's [moved]). *)
  | Begin_restart : Pid.t -> bool request
      (** [RESUMING]: [false] when a restart of this agent pid already runs
          (["A restart is already in progress for this agent"]); [true] and
          the pid held otherwise. *)
  | End_restart : Pid.t -> unit request
  | Poll : Pid.t * target option -> poll request
      (** one poll of [_watch_one] with the listing's row for the pid. *)
  | Restarted : Pid.t * (string, resume_error) result -> unit request
      (** the end of the restart a {!Resume} started. *)

exception Shut_down

type t

val create : effects -> t
val start : sw:Eio.Switch.t -> ?poll_every:float -> t -> unit
(** Loads [pending.json], forks the owner and the loop ([idle_watcher]: every
    [poll_every] seconds, 5 by default). Called once.
    @raise Invalid_argument when called twice. *)

val shutdown : t -> unit
(** Idempotent. *)

val call : t -> 'a request -> 'a
(** {pre} {!start} ran, {!shutdown} did not. {post} the owner's answer; an
    exception the step raised (a write of [pending.json] that failed: Python's
    500 from [api_adopt]) is raised here. *)

val already_in_progress : string
(** ["A restart is already in progress for this agent"] *)

(** {1 The file} *)

val load_pending : string -> (Pid.t * Yojson.Safe.t) list
(** [load_pending]: the object's entries with keys read by [int(k)] (spaces,
    a sign and digit underscores allowed), the last of equal keys at the place
    of the first. A missing or unreadable file, text that is not JSON or not
    UTF-8, a key [int] refuses: nothing. *)

val dump_pending : (Pid.t * Yojson.Safe.t) list -> string
(** [json.dumps({str(k): v for k, v in PENDING.items()})]. *)

val save_pending : string -> (Pid.t * Yojson.Safe.t) list -> unit
(** [fsutil.atomic_write]: a temporary file beside the target, flushed, mode
    0600, renamed over it; parent directories created.
    @raise Unix.Unix_error or [Sys_error] when it cannot be written. *)
