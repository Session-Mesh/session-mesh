(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The terminal WebSocket ([/ws/<name>], [ws_term]) as a state machine, over
    any PTY host transport.

    {v
    start ──> Attaching ──attach──> Attached ──app (101)──> Replaying ──admit──> Live ──relay──> Closing
                  │ (404)              │ release                    │ (1008)
    v}

    The signature is sealed: a session is built only by {!start} and moved only
    by the transitions, each taking the one state it is legal from. So no
    terminal WebSocket application exists before the host accepted the
    attachment, nothing is relayed before the authentication was checked again
    and the socket registered for logout-all ({!admit} after the 101: logout-all
    may have happened while the attachment or the upgrade was awaited), and the
    attachment is released by every path ({!release} before the 101, {!app}
    after it).

    The authentication itself is the caller's: {!Make} takes its re-check as an
    {!ADMISSION}, whose proof only that re-check makes, and {!admit} takes the
    registration, which needs the proof. *)

module type PTY = sig
  type conn

  val connect : sw:Eio.Switch.t -> (conn, [ `Host_unreachable ]) result

  val send : conn -> Mesh_wire.frame -> (unit, [ `Closed ]) result
  (** Returns when the host has the frame; blocks while it does not read. *)

  val recv : conn -> (Mesh_wire.frame, [ `Closed ]) result
  (** One frame, its length bounded by kind before it is read. *)

  val close : conn -> unit
  (** Idempotent. *)
end

val unix_pty :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  string ->
  (module PTY)
(** The Unix socket of [mesh-ptyhost] at this path. *)

type attach_error =
  | Host_unreachable
  | Refused  (** a reply that is not [C] [{ok: true}] without [outcome] *)
  | Timeout  (** no reply within the timeout (5 s in [ptyhost.py]) *)
  | V2_refused  (** acknowledged input v2 asked and not bound as asked *)

(** Why the server ends a live socket. *)
type revocation =
  | Logout  (** logout-all: 1008 ["logout"] *)
  | Restart  (** the server stops ([close_sockets]): 1012 ["restart"] *)

(** The re-check of the authentication after the 101. *)
module type ADMISSION = sig
  type credential
  (** What the re-check reads, given to {!Make.admit}. *)

  type proof
  (** That the re-check passed. Abstract in an implementation whose [recheck] is
      its only constructor (the front server's is [Web_auth.Owner_admission]):
      then the registration given to {!Make.admit}, which takes a [proof], can
      only run after a re-check that passed. *)

  val recheck : credential -> (proof, [ `Revoked ]) result
  (** Does not yield. *)
end

module Make (Pty : PTY) (Admission : ADMISSION) : sig
  type attaching
  type attached
  type replaying
  type live
  type closing
  type _ t

  val start : Term_attach.Target.t -> Term_negotiation.t -> attaching t

  val attach :
    sw:Eio.Switch.t ->
    clock:_ Eio.Time.clock ->
    timeout:float ->
    attaching t ->
    (attached t, attach_error) result
  (** [ptyhost.attach_info]: for a conditional attach that follows the size,
      the host's [list] first (its own timeout; any failure means no size
      watching), then the [attach] or [attach_if] request and its reply within
      [timeout]; then the binding ({!Term_attach.resolve}). On [Error] the
      host connection is closed.
      {pre [sw] is the HTTP connection's switch: the host connection is then
      closed with the TCP connection whatever happens, even when the 101
      cannot be written and the WebSocket application never runs.} *)

  val release : attached t -> unit
  (** Close the host connection; idempotent. For the path where the 101 is never
      sent; {!app} releases on every other path. *)

  val app : attached t -> (replaying t -> closing t) -> Ws_conn.t -> Ws_close.t
  (** The WebSocket application of an attached session, for [Ws_http.websocket]:
      after the 101, [run] gets the session in [Replaying] (the only way to that
      state), and its [Closing] state gives the close code. The host connection
      is released however it ends, including the cancellation of the application
      by {!Ws_conn.serve} when the connection ends first. Since a replaying
      session exists only inside [app], and [app] needs an attached one, no
      terminal WebSocket application can be built before the host accepted the
      attachment. [Ws_http.websocket] itself takes any application: it is not
      terminal specific. *)

  val admit :
    Admission.credential ->
    register:(Admission.proof -> revocation Eio.Promise.t * (unit -> unit)) ->
    replaying t ->
    (live t, closing t) result
  (** [Admission.recheck credential], then, on [Ok proof], [register proof],
      with nothing that yields between them: a logout-all cannot fall between
      the re-check and the registration, so it either refused the re-check or
      finds the socket registered. [admit] calls the re-check itself, so the
      proof [register] gets is the one made at that moment, never one kept
      from before an await. [Error `Revoked] closes with 1008 ["logout"]
      without registering. [register] gives the promise the server resolves
      to end the socket and the function that unregisters.
      {pre [register] does not yield.}
      Only the authentication itself is the implementation's: the types do
      not prove that [Admission.recheck] performs the server's check, nor
      that [credential] reads the current cookie generation (the front
      server's reads it through a function, when the re-check runs). *)

  val relay : wake:(unit -> unit) -> live t -> closing t
  (** The preamble ({!Term_attach.preamble}), then both directions until the
      host exits or goes away (1000), the browser closes or goes away, or the
      server revokes the socket (1008 or 1012). [wake] is called on a clean
      release of the human input lease. Unregisters on every path. *)
end
