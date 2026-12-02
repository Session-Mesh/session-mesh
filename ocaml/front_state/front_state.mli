(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The front's state hub: the in-memory state [server.py] keeps for its
    session list and its hook events, with one owner under Eio, ready for the
    step where the front becomes the only server.

    {b Ownership.} One fiber, the {e owner}, holds every mutable value of the
    hub: the session list ({!Mesh_session_state.Sessions_state}), the hook
    events ({!Mesh_session_state.Event_state}) and the board signal registry
    ({!Mesh_server_state.Signal_bus}). Python's unit of atomicity is the code
    between two [await]s on one event loop; here it is one {!request}, which
    the owner runs to its end before it takes the next. No other fiber and no
    system thread reads or writes these values: the others send a {!request}
    and wait for its typed answer. The owner never calls an effect, a
    producer or another owner: it does no I/O and never waits, so a request
    always ends and no lock order exists between owners. The loops of the
    session list (the round and the host read) run in their own fibers and do
    their I/O (host, producer) outside the owner, then send the result.

    {b Lifecycle.} {!create} builds the state (no fiber runs); {!start} forks
    the owner and the loops under the caller's switch; {!shutdown} stops them.
    A request sent after {!shutdown} raises {!Shut_down}.

    {b Effects.} Clocks, randomness, the PTY host, the files the event route
    writes, the wake dispatcher and HTTPS are values of {!effects}: the tests
    give doubles. *)

(** {1 Effects} *)

(** [server.host]'s judgement of a PTY host reply. *)
type host_reply =
  | Reply of Yojson.Safe.t
  | Refused of string  (** [{"error": text}]: [HTTPBadRequest(text)] *)
  | Refused_not_text  (** an [error] that is not text: [TypeError], a 500 *)
  | Unreachable  (** [HTTPServiceUnavailable] *)

(** One read of the host's list ([_read_host]). *)
type host_read = {
  raw : Yojson.Safe.t list;  (** the sessions; [[]] when not listed *)
  listed : bool;
  identity : string option;
      (** the host's identity, when the same on both sides of the read *)
  order : float;  (** the monotonic clock at the start of the read *)
}

(** HTTPS for the push notifier. A stub until the push owner moves here: no
    request leaves the process. *)
module Https : sig
  type t
  type error = Not_available

  val stub : t

  val post :
    t ->
    url:string ->
    headers:(string * string) list ->
    body:string ->
    (int, error) result
  (** {post} [Error Not_available] for {!stub}. *)
end

(** The conversation a hook reported, for the identity registry
    ([respawn.claim_identity] with source [hook]). *)
type claim = {
  name : string;
  created : float;
  nonce : string;
  agent : string;
  sid : string;
  evidence : string;  (** [hook:<name>] or [hook:report] *)
  fill_only : bool;  (** Gemini, Antigravity and Vibe only fill a missing id *)
}

type effects = {
  wall : unit -> float;  (** [time.time()] *)
  mono : unit -> float;  (** [time.monotonic()] *)
  sleep : float -> unit;
  random_bytes : int -> string;
  host : Yojson.Safe.t -> host_reply;
      (** [server.host] on an untyped request, read as the Python caller
          reads the reply (the event route's list: a malformed row is
          Python's 500, which the typed rows of {!Pty_op} keep as
          [Unreadable]) *)
  pty : 'a. 'a Pty_op.t -> ('a, Pty_error.t) result;
      (** a typed operation through {!Pty_client} *)
  read_host : unit -> host_read;  (** [_read_host] *)
  pi_foreground : leader:int -> reported:int -> (int * float) option;
      (** [_foreground_pi_report] once both pids are integers *)
  claim_conversation : claim -> unit;  (** best effort, never raises *)
  wake_trigger : unit -> unit;  (** [agent_wakes.trigger()] *)
  log : string -> unit;
  https : Https.t;
}

(** {1 The listing producer} *)

(** One full listing ([produce_round]): the rows and the other fields. *)
type listing = {
  rows : Yojson.Safe.t list;
  top : (string * Yojson.Safe.t) list;
  listed : bool;
}

(** The fields of an answer that are not the listing's ([_read_extras]); a
    [None] keeps the last value, as a failed read does. *)
type extras = {
  update : Yojson.Safe.t option;
  session_requests : Yojson.Safe.t option;
  agent_mail_consent : Yojson.Safe.t option;
}

(** What builds the rows. Its functions run in the loops' fibers, never in
    the owner. *)
type builder = {
  build :
    Yojson.Safe.t list -> Yojson.Safe.t list * (string * Yojson.Safe.t) list;
}
(** The builder of the [ready: false] rows of the sessions a host list newly
    names, and of the top to publish while there is none ([_members]). It is
    applied by the owner: {b runtime-only}, it must do no I/O and not wait. *)

module type PRODUCER = sig
  val membership : Yojson.Safe.t list -> builder
  (** [membership raw]: the I/O of [_members] (organisation, recovery
      snapshot), in the loop's fiber, then its pure {!builder}. *)

  val round : host_read -> listing
  (** [_listing]. May raise: the round is then logged and ends. *)

  val unconfirmed : unit -> (string * float) list
  (** The incarnations whose wake line nobody followed. *)

  val extras : unit -> extras
end

(** {1 The hub} *)

type t

exception Shut_down

val create : effects -> t
(** [generation] and [floor] start from the wall clock in ms; the instance
    token and the diff-selector key are drawn from [random_bytes]. *)

val start :
  sw:Eio.Switch.t ->
  ?producer:(module PRODUCER) ->
  ?snapshot_every:float ->
  t ->
  unit
(** Forks the owner and, with a [producer], the round loop
    ([snapshot_loop], every [snapshot_every] seconds, 10 by default, or when
    asked) and the host read loop ([read_loop]). Without a producer no round
    runs: the session list stays the empty skeleton. Called once. *)

val shutdown : t -> unit
(** Stops the owner and the loops. Idempotent. *)

val effects : t -> effects

val diff_selector_key : t -> string
(** This process's key for the portfolio diff selectors (32 bytes): a selector
    minted by [server.py] is never accepted here, nor the reverse. *)

(** {1 Planned owners} *)

(** The owner of the dictation worker, for the step where [server.py] is gone
    (the six [/api/transcribe*] routes stay forwarded until then: two
    processes never share one worker). Declared here so that the dictation
    cutover writes its handlers against this interface; not implemented yet,
    and nothing instantiates it.

    It holds what [start_dictation] keeps in [app]: the Node worker, spawned
    and supervised under the hub's switch when [MESH_WHISPER_URL] is set
    (environment: [PATH] and [MESH_WHISPER_*] only), its private socket
    directory, the bridge secret (32 random bytes, hex), the principal (the
    HMAC of the cookie generation) and whether the worker confirmed it, the
    disabled reason, and the 32 transfer slots. *)
module type DICTATION = sig
  type t

  type disabled =
    | Not_configured  (** [MESH_WHISPER_URL] unset *)
    | Worker_failed of string  (** the worker did not start, or exited *)

  type slot
  (** One of the 32 transfer places; only {!with_slot} builds one, so a
      transfer cannot reach the worker without holding a place. *)

  val start :
    sw:Eio.Switch.t -> getenv:(string -> string option) -> effects -> t
  (** Spawn the worker when configured and watch it: its exit disables
      dictation ([_watch_dictation]). *)

  val state : t -> (unit, disabled) result

  val sync_principal : t -> generation:string -> (unit, disabled) result
  (** [_sync_dictation_principal]: send the principal of this cookie
      generation to the worker, serialised, before a transfer and after
      [logout-all]. *)

  val with_slot : t -> (slot -> 'a) -> ('a, [ `Busy ]) result
  (** A transfer place, or [`Busy] when the 32 are taken. *)

  val relay :
    slot ->
    meth:string ->
    path:string ->
    headers:(string * string) list ->
    body:Eio.Flow.source_ty Eio.Resource.t ->
    (int * (string * string) list * string, disabled) result
  (** One request to the worker. {b Deliberate deviation} from [api_dictation]:
      when the worker answers before it has read the whole body, the relay
      still reads (or drains) the request body while it answers, where Python
      can lose the answer to an [EPIPE] (issue #331). *)

  val shutdown : t -> unit
  (** [_close_dictation]: close the client, stop the worker, remove its
      directory. *)
end

(** {1 Requests} *)

(** What a hook event did ([api_event] after its foreign check). *)
type recorded =
  | Duplicate
  | Stale
  | Applied of { previous : Mesh_session_state.Hook_event.kind option }

(** What the wake dispatcher reads of an incarnation's hook events
    ([_agent_wake_live]): its last finished turn, the generation of that turn
    and the current kind. *)
type idle = {
  idle_since : float option;  (** [event_state.idle_since] *)
  idle_generation : int option;  (** [event_state.idle_generation] *)
  turn : Mesh_session_state.Hook_event.kind option;  (** [event_state.current_type] *)
}

(** Every request the owner answers, indexed by its answer. Closed: a new
    operation is a new constructor and the owner's match is exhaustive. *)
type _ request =
  | Take_token : Mesh_session_state.Event_state.Incarnation.t -> bool request
  | Foreign :
      Mesh_session_state.Event_state.Incarnation.t
      * Mesh_session_state.Hook_event.t
      * string option
      -> Mesh_session_state.Event_state.foreign option request
  | Record : {
      incarnation : Mesh_session_state.Event_state.Incarnation.t;
      event : Mesh_session_state.Hook_event.t;
      pi_process : (int * float) option;
    }
      -> recorded request
      (** [duplicate], [current_type] and [apply] in one step, as Python runs
          them between two awaits *)
  | Expose : {
      mesh : Yojson.Safe.t list;
      raw : Yojson.Safe.t list;
      prune : bool;
    }
      -> Yojson.Safe.t list request
  | Event_report : Yojson.Safe.t request
  | Ask_round : (int * float) request
      (** [wait]'s start: a round and a read are wanted; the ticket and the
          monotonic start *)
  | Want_round : unit request  (** [wanted.set()] *)
  | Answered : {
      ticket : int;
      start : float;
      seconds : float;
      wait_complete : bool;
    }
      -> bool request
  | Answer : { since : int option; client_version : string } -> string request
  | Publish_signal : Yojson.Safe.t * float -> bool request
      (** [SIGNALS.publish(envelope, created)]; [false] for an invalid one *)
  | Discard_board_signal : string -> unit request
      (** [_purge_board_signal] *)
  | Discard_board_signal_of : string * float -> unit request
      (** [SIGNALS.discard_if] of [api_kill]: the board hint of this one
          incarnation ([name], [created]) *)
  | Signals : Mesh_server_state.Signal_bus.reference list request
  | Begin_read : string -> unit request
  | End_read : string -> unit request
  | Membership : { read : host_read; builder : builder } -> unit request
  | Round_host : host_read -> unit request
  | Has_top : bool request
  | Round_publish : {
      listing : listing;
      unconfirmed : (string * float) list;
    }
      -> unit request
  | Round_started : unit request
  | Round_finished : unit request
  | Set_extras : extras -> unit request
  | Purge_board_signals : (string * float) list -> unit request
      (** [_purge_invalid_board_signals]: forget the board hints whose
          session ([name], [created]) is not in this live list *)
  | Idle_facts : Mesh_session_state.Event_state.Incarnation.t -> idle request
      (** for the wake dispatcher (ocaml/web/mail_wake.ml) *)
  | Still_idle : { name : string; generation : int option } -> bool request
      (** [event_state.still_idle], after a typed notice *)
  | Open_record : {
      session : string;
      identity : float;
      command : Open_queue.command;
    }
      -> bool request
      (** [record_board_open], [record_board_refresh],
          [record_demo_scene_open] (the open queue, {!Open_queue}) *)
  | Open_discard : {
      family : Open_queue.family;
      session : string;
      identity : float option;
    }
      -> unit request
      (** [discard_board_open], [discard_demo_scene_open] *)
  | Open_snapshot : (string * float) list option -> Yojson.Safe.t list request
      (** [opens.snapshot(live)], for the listing *)
  | Open_document : (int -> Yojson.Safe.t) -> unit request
      (** [api_open]'s append: [_prune()], the entry built from its sequence number, then
          the bound ({!Open_queue.record_document}) *)
  | Open_targets : string -> string list request
      (** the targets of the documents a session opened, unpruned ([_mtimes]) *)
  | Board_updated : {
      envelope : Yojson.Safe.t;
      identity : float;
      name : string;
      refresh : bool;
    }
      -> bool request
      (** [_publish_board_update]: [SIGNALS.publish], then, for an agent's write ([refresh]),
          [record_board_refresh], as one request (Python has no await between them); [false]
          for an invalid envelope, which queues nothing *)

val call : t -> 'a request -> 'a
(** Send the request to the owner and wait for its answer.
    {violates} {!Shut_down} after {!shutdown}, or before {!start}. *)

val wait : t -> seconds:float -> wait_complete:bool -> unit
(** [SessionsState.wait]: ask for a round and a read, then poll {!Answered}
    every 50 ms until it holds. Python wakes on each change instead: an answer
    may come up to 50 ms later here. *)

val restore_guard : string
(** [server.RESTORE_GUARD]. *)
