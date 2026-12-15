(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner of the agent mail wakes, for the step where the front is the only
    server: what [server.py] keeps in [app["agent_wakes"]] (the dispatcher, its
    trigger and the lock its [mutate] takes) and [app["pi_wakes"]] (the Pi
    connections, {!Mesh_pi_wake}).

    {b Ownership.} One value per process. The mailbox file has one writer at a
    time ({!Mesh_agent_mail}); this owner serialises the claim, the notice and
    its completion ({!Mesh_agent_wake.Dispatcher.dispatch_once}) with the
    writes that remove a message or change a consent ({!mutate}), as
    [Dispatcher.mutate] does. It must not run while [server.py]'s dispatcher
    runs on the same mailbox: [mesh-web] does not instantiate it (the routes of
    {!Mail_routes} stay forwarded there); the test server
    [web/test/front_wake_web.exe] does, with no [server.py] behind it.

    {b Dispatcher.} [start] forks the run loop of [agentwake.Dispatcher._run]:
    a pass when triggered, then the wait {!Mesh_agent_wake.Dispatcher.next}
    gives (transport back-off that a trigger cannot shorten, a short readiness
    wait, or the next trigger). A pass reads the host's list and builds the
    targets as [_agent_wake_live] does, with the idle facts of the hub's event
    state ({!Front_state.Idle_facts}); a failure of the read or of the mailbox
    is a transport deferral. The mailbox calls of a pass (claim, mark) run
    through [blocking], in a thread as Python's [asyncio.to_thread]: while
    another process holds the mailbox's [flock], the pass waits there and the
    routes keep answering.

    {b Notices.} [wake_notify]: a Pi notice goes to its stream; a notice for an
    agent of [AGENT_WAKE_PRESETS] is deferred ([not_idle]) without a finished
    turn, else sent to the PTY host ([notify_if]), and a typed notice whose
    turn is no longer the last one has its Enter withdrawn ([cancel_submit]).

    {b Claude and Codex.} A Claude session with Mesh's messaging socket is
    woken by one line on it ({!Claude_poster}): once a line was written for a
    batch, nothing is typed for it. A Codex session whose conversation is known
    exactly is woken by [codex queue] unless [MESH_CODEX_QUEUE_WAKE=0]
    ({!Codex_wake}); discovery of an exact identity may defer delivery and
    remains retryable without an inbox read. Disabling queue wake leaves it
    [wake_unsupported]. A terminal's clean
    human-input lease release calls {!trigger} ({!Front_terminal.create}'s
    [wake]). *)

type json = Yojson.Safe.t
type t

type deps = {
  hub : Front_state.t;
  environment : Client_intf.environment;  (** the event state the targets read *)
  mail : Mesh_agent_mail.t;
  host : json -> Host_request.outcome;  (** [server.host] *)
  blocking : 'a. (unit -> 'a) -> 'a;
      (** a mailbox call from a route ([asyncio.to_thread]) *)
  mono : unit -> float;  (** the event loop's clock *)
  within : float -> (unit -> unit) -> bool;
      (** [within s f]: run [f] for at most [s] seconds; [false] when the time
          ran out *)
  log : string -> unit;
  claude : Claude_poster.t;  (** [app["claude_wakes"]] *)
  codex : Codex_wake.t;  (** [app["codex_wakes"]] *)
}

val create : deps -> t
(** Nothing runs before {!start}. *)

val start : sw:Eio.Switch.t -> t -> unit
(** Forks the dispatcher's loop and the Pi notices' expiry, then triggers a
    pass ([Dispatcher.start]: claimed or pending work of a previous run
    resumes). Called once. *)

val shutdown : t -> unit
(** [stop_pi_wakes]: no new Pi stream, every open one ends. Idempotent. *)

val trigger : t -> unit
(** [agent_wakes.trigger()]: coalesced. *)

val mutate : t -> (unit -> 'a) -> 'a
(** [agent_wakes.mutate]: the mailbox call under the dispatcher's lock, so that
    no message removal or consent change falls between a claim and its
    completion. *)

val mail : t -> Mesh_agent_mail.t
val blocking : t -> (unit -> 'a) -> 'a

val unconfirmed : t -> (string * float) list
(** [claude_wakes.unconfirmed() | codex_wakes.unconfirmed()]. *)

val note_inbox_read : t -> name:string -> created:float -> unit
(** [note_inbox_read] of both: the agent looked at its inbox. *)

val connector_notice :
  t ->
  recipient:Mesh_mail_ids.Identity.t ->
  reserve:(unit -> (string * string list * string) option) ->
  defer:(string list -> string -> unit) ->
  unit
(** Reserve an approved connector batch under the wake lock and send the usual
    fixed inbox notice to the current incarnation. A definite readiness
    refusal releases its reservation immediately; an unresolved reservation
    becomes retryable after the store's bounded lease. *)

(** {1 Pi streams} *)

type stream_refusal = Closing | Already_connected

val pi_stream :
  t ->
  Mesh_mail_ids.Identity.t ->
  keep_alive:bool ->
  (Ws_http.response_action, stream_refusal) result
(** [Connections.stream]: the NDJSON response ([{"ready":true}], then each
    notice, [{"heartbeat":true}] after 15 s without one), registered before the
    head is written and removed when the stream ends (a failed write, or
    {!shutdown}). *)

val pi_acknowledge : t -> Mesh_mail_ids.Identity.t -> Mesh_mail_ids.Hex32.t -> bool
(** [Connections.acknowledge]. *)

(** {1 For the tests} *)

val notify :
  ?on_definite_refusal:(unit -> unit) ->
  t ->
  Mesh_agent_wake.request ->
  (Mesh_agent_wake.reply, [ `Transport_failure ]) result
(** Exercise the exact connector claim callback with a synthetic notice. *)

val targets : t -> json list option
(** [_agent_wake_live]: the live identities with their transport fields, or
    [None] when Python's would raise. *)
