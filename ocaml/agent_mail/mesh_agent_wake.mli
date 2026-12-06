(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The wake dispatcher ([agentwake.py]): one pass over the live incarnations
    claims their durable wake generations, asks the PTY owner to inject each
    notice, and marks a generation injected only on acceptance; the retry
    policy; the Codex [queue] wake state.

    This library holds the decisions. It starts no process, opens no socket and
    has no event loop: the PTY notifier and the clock are arguments, and the
    caller (the front server) runs {!Dispatcher.dispatch_once} under its own
    mailbox lock, which is what [Dispatcher.mutate] is for in Python (a message
    removal or consent change must not interleave with claim, notify, complete).
*)

open Mesh_mail_ids

type target = {
  identity : Identity.t;
  wake_unsupported : bool;
      (** [wake_unsupported is True]: never typed to; the message waits. *)
  wake_capable : bool;
      (** [wake_capable is True]: the host can do the atomic [notify_if]. *)
  extras : (string * Yojson.Safe.t) list;
      (** Of [idle_since], [wake_socket], [wake_codex], [idle_generation]: those
          present, copied to the request. *)
}
(** A live incarnation as the PTY owner lists it. *)

val target_of_json : Yojson.Safe.t -> target option
(** [None] when [id], [created], [agent] are not a valid incarnation. *)

val targets_of_json : Yojson.Safe.t list -> (target list, [ `Malformed ]) result
(** Python raises on a malformed entry, which the run loop turns into a
    transport deferral: [Error `Malformed] stands for that. *)

type request = {
  name : Name.t;
  created : Stamp.t;
  agent : string;
  notification_id : Hex32.t;
  count : int;
  through_seq : int;
  extras : (string * Yojson.Safe.t) list;
}
(** The [notify_if] request sent to the PTY owner. *)

val request_to_json : request -> Yojson.Safe.t

type reply = { ok : bool; accepted : bool; reason : string option }
(** The owner's answer, by the truthiness Python gives it: [ok] is truthy,
    [accepted] is [True], [reason] a string. *)

val reply_of_json : Yojson.Safe.t -> reply option
(** [None] for something that is not an object. *)

val reply_to_json : reply -> Yojson.Safe.t

type outcome = Delivered | Readiness_deferred | Transport_deferred

module Dispatcher : sig
  type notify = request -> (reply, [ `Transport_failure ]) result
  (** [Error] is an exception of the Python notifier: it defers the pass. *)

  type mailbox = { run : 'a. (unit -> 'a) -> 'a }
  (** How a pass runs its mailbox calls. *)

  val dispatch_once :
    ?mailbox:mailbox ->
    Mesh_agent_mail.t ->
    notify:notify ->
    listed_at:float ->
    target list ->
    (outcome, Mesh_agent_mail.error) result
  (** One pass. [Error] is a mailbox failure the Python pass would raise; the
      run loop treats it as {!Transport_deferred}. Each mailbox call (the
      claim, the mark of an injected notice) goes through [mailbox.run]
      (default: called in place), so that an event loop can run them in a
      thread as Python's [asyncio.to_thread] does: they wait for the mailbox's
      [flock], which another process may hold. [notify] is called in place. *)

  val mail_live : listed_at:float -> target list -> Mesh_agent_mail.Live.t
  (** [listed_at]: a time taken before the targets were listed
      ({!Mesh_agent_mail.Live.make}). *)

  type config
  (** The retry schedule of the run loop. *)

  val config : retry_seconds:float -> max_retry_seconds:float -> config
  (** The maximum is never below the base. Python defaults 1.0 and 60.0. *)

  val default_config : config

  type wait =
    | Sleep_until_deadline of float
        (** Triggers are coalesced and cannot shorten it: sleep this long. *)
    | Wait_trigger_up_to of float
        (** A trigger or this long, whichever first. *)
    | Wait_trigger  (** Until a trigger. *)

  type next = {
    wait : wait;
    retry : float;
    rerun : bool;  (** Pass again at once after the wait. *)
  }

  val initial_retry : config -> float

  val next : config -> retry:float -> outcome -> next
  (** [Transport_deferred]: the wait is [retry], the next [retry] doubles up to
      the maximum. [Readiness_deferred]: [retry] resets, short wait.
      [Delivered]: [retry] resets, wait for a trigger. *)
end

(** The Codex [queue] wake:
    [codex queue --thread <uuid> --message <fixed text>]. One execution per
    notification, recorded durably before the process starts and never repeated;
    only exit 0 is delivery. The process runner, the thread check and the clock
    are arguments. *)
module Codex_queue : sig
  val queue_text : string
  val max_tracked : int

  val min_interval_seconds : float
  (** 5.0: a wake for a conversation is refused with [throttled] when the
      previous one for the same conversation started less than this ago. *)

  val output_max : int

  val timeout_seconds : (string -> string option) -> float
  (** [MESH_CODEX_QUEUE_TIMEOUT_SECONDS], 1 to 60, default 15. *)

  val limit : (string -> string option) -> int
  (** [MESH_CODEX_QUEUE_MAX_TRACKED], 1 to 1024, default 1024. *)

  val enabled : (string -> string option) -> bool
  (** On unless [MESH_CODEX_QUEUE_WAKE] is exactly ["0"]. *)

  val environment : (string * string) list -> (string * string) list
  (** The allow-list of variables [codex queue] gets. *)

  val valid_home : string -> bool
  (** An absolute folder without NUL and without ["."] or [".."] component. *)

  val queue_environment :
    (string * string) list -> string option -> (string * string) list option
  (** The environment [codex queue] gets from the base and the target's home
      (see [verify]); [None] for a refused home. *)

  val is_thread : string -> bool
  (** An exact lower-case UUID. *)

  type deps = {
    path : string;
    base_environment : unit -> (string * string) list;
    verify : name:Name.t -> created:Stamp.t -> (string * string option) option;
        (** The conversation id the incarnation runs now, checked just before
            the start, and the Codex home its account declares: [None] runs
            [codex queue] with the allow-listed environment as it is (the
            default account), [Some home] with [CODEX_HOME=home] in its place. A
            home that is not absolute, or holds a NUL, ["."] or [".."], is
            refused as [stale_incarnation] and nothing is run. *)
    run :
      binary:string ->
      thread:string ->
      environment:(string * string) list ->
      bool;
        (** True only for exit 0 within the time and output limits. *)
    which_codex : path:string -> string option;
    clock : unit -> float;
    monotonic : unit -> float;
        (** Monotonic seconds, for the per-conversation interval only. *)
    log : string -> unit;
  }

  type t

  val create : ?enabled:bool -> ?limit:int -> deps -> t

  val retain : t -> (string * float) list -> unit
  (** Forget the attempts of incarnations that are gone: [(name, created)] of
      the live ones. *)

  val unconfirmed : t -> (string * float) list
  val note_inbox_read : t -> name:string -> created:float -> unit
  val post : t -> request -> thread:string option -> reply

  val is_damaged : t -> bool
  (** The state file could not be read or set aside: every wake stays
      unconfirmed. *)

  val doubt_pending : t -> bool
  (** A repair wrote the marker "all incarnations in doubt", cleared by the next
      {!retain}. *)
end
