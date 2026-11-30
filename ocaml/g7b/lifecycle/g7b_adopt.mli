(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


(** Moving an agent that runs outside the mesh into it (server.py
    [api_adopt], [resume_target], [_stop_and_relaunch], [_wait_dead]), now or
    once it looks idle (the [PENDING] store, [looks_idle], [_watch_one] and
    one round of [idle_watcher]).

    Everything the relaunch needs is checked before the agent is stopped; a
    second resume of one agent process is refused while the first runs (the
    [RESUMING] set, released on every exit); the new session is started only
    once the old process is gone or a zombie ([Dead.t], made only by
    [wait_dead]). The resume state of a server (pending tabs, agents being
    resumed, finished moves) is a value of type [state]. *)

type json = Yojson.Safe.t

module type ENV = sig
  include G7b_host.HOST

  val wall : unit -> float
  (** [time.time()]. *)

  val sleep : float -> unit G7b_error.r
  val sessions : unit -> json G7b_error.r
  (** [await sessions(organisation_lock=...)]: [{"mesh", "external"}]. *)

  val home : unit -> string
  (** [str(Path.home())]. *)

  val is_dir : string -> bool
  val allows_cwd : string -> bool
  val is_home_directory : string -> bool
  val resume_argv : json -> string list G7b_error.r
  (** [_resume_argv(agent)]. *)

  val opencode_command : string -> cwd:string -> (string * string option) G7b_error.r
  val pi_runtime : unit -> json G7b_error.r
  val prepare_vibe : string -> cwd:string -> G7b_launch.vibe G7b_error.r

  val terminate : json -> [ `Sent | `Gone ] G7b_error.r
  (** [os.kill(pid, SIGTERM)]: [`Gone] for [ProcessLookupError]. *)

  val read_stat : json -> json G7b_error.r
  (** [discover.read_stat(pid)]: [null] when gone, else a sequence whose
      second item is the process state. *)

  val new_session : extra:G7b_session.extra -> G7b_launch.start -> string G7b_error.r
  (** Its failures other than HTTP ones carry Python's [repr(e)] ([Crash],
      [Os_error]): the 503 of a failed restart quotes it. *)

  val save_pending : json -> unit G7b_error.r
  (** [save_pending]: [{str(pid): request}] written whole. *)

  val log : string -> unit
end

(** The old agent process gone (or a zombie): what starting its
    conversation again in the mesh requires. *)
module Dead : sig
  type t = private { pid : json }
end

type state
(** [PENDING], [RESUMING] and [DONE]. *)

val create : unit -> state
val pending_json : state -> json
(** [{str(pid): request}] in insertion order. *)

val done_json : state -> json
val load_pending : state -> (unit -> string option G7b_error.r) -> unit G7b_error.r
(** [load_pending] given the file's text ([None]: an [OSError]). *)

val idle_observable : string list
val codex_quiet : float

type streak
(** [idle_watcher]'s count of consecutive idle polls per pending tab. *)

val new_streak : unit -> streak
val streak_of_list : (json * int) list -> streak
val streak_json : streak -> json

val mark_resuming : state -> json -> unit
(** Another resume of this agent process is in progress (a concurrent
    request holds it in [RESUMING]). *)

module Make (E : ENV) : sig
  val looks_idle : json -> bool G7b_error.r
  val wait_dead : json -> Dead.t option G7b_error.r
  (** [_wait_dead(pid)]: polled every 0.2 s for 10 s of [time.time()]. *)

  val relaunch :
    Dead.t ->
    cwd:string ->
    command:string ->
    kind:string ->
    pi_runtime:json option ->
    vibe:G7b_launch.vibe option ->
    opencode:(string * string option) option ->
    string G7b_error.r
  (** The [new_session] of [_stop_and_relaunch], after the stop. *)

  val resume_target : state -> json -> string G7b_error.r
  val adopt : state -> body:string -> G7b_body.reply G7b_error.r
  (** [api_adopt]. *)

  val watch_one : state -> streak -> json -> json -> unit G7b_error.r
  (** [_watch_one(pid, data, streak)]. *)

  val watch_round : state -> streak -> unit G7b_error.r
  (** One iteration of [idle_watcher]'s loop. *)
end
