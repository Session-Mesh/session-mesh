(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [server.SessionsState]: what [GET /api/sessions] answers, kept by the one
    background round. This is the state machine without its tasks: the
    asyncio events, the host reads and the listing itself stay with the
    caller; every clock and the process-instance token are arguments.

    A row is a JSON object with at least ["name"] (string), ["created"]
    (number), ["rank"] (number or null) and ["ready"] (bool). A state is
    mutable and single-owner (Python's runs on the event loop).

    {b Contract of} {!answer}: the text is the one [SessionsState.answer]
    writes, byte for byte, for the same sequence of {!publish} and {!members}
    calls and the same clocks. The rows' text is encoded once, by {!publish}. *)

type t

type host = Host_ok | Host_silent | Host_restarted

val host_to_string : host -> string

val host_silent_after : float
(** 1 s *)

val removed_keep : float
(** 600 s: a removal stays answerable to [since]. *)

val forge_watch_off : Yojson.Safe.t
(** [forgeWatch] until a forge watch provider sets it: off, no auto-approve. *)

val create : now:float -> instance:string -> t
(** [generation] and [floor] start from the time in ms, so that they never go
    back across a restart; [instance] names this process. *)

val generation : t -> int
val floor : t -> int
val ready : t -> int

val read_done : t -> float
(** The order of the newest host read handled. *)
val host : t -> host
val has_top : t -> bool

val row_names : t -> string list
(** The published rows' names, in the listing's order. *)

val tick : t -> int
(** Incremented by every {!publish} and {!members}: what [changed()] wakes
    waiters for. *)

val set_extras :
  t ->
  ?update:Yojson.Safe.t ->
  ?session_requests:Yojson.Safe.t ->
  ?agent_mail_consent:Yojson.Safe.t ->
  ?forge_watch_requests:Yojson.Safe.t ->
  ?forge_watch:Yojson.Safe.t ->
  unit ->
  unit
(** A field that is not given keeps its last value ([_read_extras]). *)

val publish : t -> now:float -> Yojson.Safe.t list -> (string * Yojson.Safe.t) list -> unit
(** Take the rows of a listing and its other fields ([top], an object with at
    most one ["external"], ["folders"], ... member); one generation for every
    changed row. *)

val answer :
  t ->
  since:int option ->
  now:float ->
  mono:float ->
  client_version:string ->
  restore_guard:string ->
  string
(** The JSON text: the rows changed after [since] and the names removed since,
    or every row ([full]) when [since] is absent or unknown here. *)

val parse_since : string option -> int option
(** The [since] query value: 1 to 16 ASCII digits, else [None]. *)

val live : t -> Yojson.Safe.t list -> Yojson.Safe.t list
(** The first row of each session of the latest host list among the rows, in
    the listing's order (newest first, then the owner's rank). *)

type read = {
  raw : Yojson.Safe.t list;  (** the host's sessions *)
  listed : bool;  (** the read succeeded *)
  order : float;  (** [time.monotonic()] at the start of the read *)
}

val members :
  t ->
  now:float ->
  read ->
  build:(Yojson.Safe.t list -> Yojson.Safe.t list * (string * Yojson.Safe.t) list) ->
  unit
(** [membership]: publish a host list at once. A read older than the latest
    one published changes nothing; a failed one makes the host silent, a
    successful one ends that. [build new_sessions] gives the [ready: false]
    rows of the sessions the list newly names and the top to publish while
    there is none (Python builds them from the organisation and the
    recovery snapshot, which stay with the caller); it is called only when
    something must be published, and the list is published only if no newer
    one was meanwhile (an asynchronous caller re-checks after [build]). *)

val begin_read : t -> key:string -> mono:float -> unit
val end_read : t -> key:string -> unit

val silent : t -> mono:float -> bool
(** A failed last read, or a read pending longer than {!host_silent_after}
    that started after the last one handled. *)

val round_started : t -> unit
val round_finished : t -> unit

val wait_answered :
  t -> ticket:int -> start:float -> mono:float -> seconds:float -> wait_complete:bool -> bool
(** The condition [wait] polls: the round it asked for finished, the time ran
    out, or (unless [wait_complete]) a read that started after the request was
    published, or the host is silent and [host_silent_after] passed. *)

val answered :
  finished:int ->
  ticket:int ->
  read_done:float ->
  host:host ->
  start:float ->
  mono:float ->
  seconds:float ->
  wait_complete:bool ->
  bool
(** {!wait_answered} on explicit values. *)

val next_ticket : t -> int
(** [started + 1]: the next round to start begins after the request. *)

val round_host : t -> listed:bool -> identity:string option -> unit
(** [sessions_round]'s host bookkeeping: a changed identity of the PTY host
    reads "restarted". *)

val round_publish :
  t ->
  now:float ->
  rows:Yojson.Safe.t list ->
  top:(string * Yojson.Safe.t) list ->
  unconfirmed:(string * float) list ->
  unit
(** The listing of a round: its rows marked [ready: true] (and
    [wake_unconfirmed] for a session named in [unconfirmed]) published with
    the sessions already known. *)

(** Project one locally approved incarnation from a fresh listing. The caller
    must check the runner binding and current grant on every read. Set [interactive] only after explicit input consent. *)
val scoped_row : t -> interactive:bool -> mono:float -> name:string -> created:float ->
  (Yojson.Safe.t, [ `Unavailable | `Out_of_scope | `Too_large ]) result

(** Same projection over a fresh producer round. A List grant alone requires
    [interactive:false]. An unsuccessful round never yields a row. *)
val scoped_row_of_listing :
  listed:bool -> rows:Yojson.Safe.t list -> interactive:bool -> name:string -> created:float ->
  (Yojson.Safe.t, [ `Unavailable | `Out_of_scope | `Too_large ]) result
