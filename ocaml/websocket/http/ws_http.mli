(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** An HTTP/1.1 server loop on cohttp's request parser, with a handle on each
    TCP connection.

    cohttp-eio's [Server.run] is not used: it reads the next request of a
    keep-alive connection wherever the handler stopped reading the body (a body
    the handler ignored was parsed as the next request), it has no timeout, and
    it gives a handler no way to end its connection. Handlers answer with
    {!response_action}, not cohttp-eio's, whose writer is abstract outside its
    own loop. {!run} ([Eio.Net.run_server], one switch per connection) differs
    in these ways:

    - {b Framing.} The head is checked before cohttp parses it, and the framing
      of the body is decided once from it (RFC 9112, section 6.3). These get a
      400 and the end of the connection, so no byte after them is read as a
      request: a line not ending with CRLF; a line folded on the next one; a
      field name that is not a token or is followed by a blank; a control
      character in a value; both [Transfer-Encoding] and [Content-Length];
      [Content-Length] repeated, or not decimal digits, or above 18 digits once
      its leading zeros are removed; [Transfer-Encoding] repeated, or whose last
      coding is not its only [chunked]; no [Host] in HTTP/1.1, or [Host]
      repeated. The body the handler receives ends where the framing says; a
      chunked body is decoded strictly (a size of hexadecimal digits with an
      optional extension, CRLF after each chunk's data, trailers ignored). Up to
      64 bytes of empty lines before the request line are ignored (RFC 9112,
      section 2.2), as aiohttp does.
    - {b Unread body.} After a [`Response], what the handler left of the body is
      read and discarded, at most [max_drain] bytes within [linger_timeout],
      before the next request is read. A larger or slower body, or a malformed
      chunked body, ends the connection.
    - {b Bounds of the head.} At most [max_headers] field lines; a target and a
      field value of at most [max_field] bytes; a field name of at most
      [max_name] bytes. Beyond them: 400, then the end of the connection. The
      input buffer holds at most the longest head these bounds allow.
    - {b Timeouts.} The head of the first request must be complete
      [head_timeout] after the accept (one deadline for the whole head, which
      bytes sent slowly do not move). Between requests, the next one's first
      byte must come within [keep_alive_timeout], and its head within
      [head_timeout] after it. The handler and an upgraded connection run
      without these timeouts. A timeout ends the connection without a response.
    - {b Connections.} At most [max_connections] at a time: [Eio.Net.run_server]
      accepts no more until one ends (they wait in the listen backlog).
    - {b Upgrade.} After an [`Expert] response the connection is the handler's
      and no further request is read on it.
    - Each request gets the {!Connection.t} it came on, whose {!Connection.drop}
      shuts the socket down (the pending output is abandoned). *)

module Connection : sig
  type t

  val shutdown : t -> [ `Send | `All ] -> unit
  (** Shut the socket down for sending, or in both directions (then the
      connection is dropped). Nothing after a drop. *)

  val drop : t -> unit
  (** [shutdown t `All]. *)

  val dropped : t -> bool
end

type limits = {
  max_connections : int;
  head_timeout : float;  (** seconds *)
  keep_alive_timeout : float;  (** seconds *)
  linger_timeout : float;  (** seconds *)
  max_drain : int;  (** bytes *)
  max_headers : int;
  max_field : int;  (** bytes *)
  max_name : int;  (** bytes *)
}

type response_action =
  [ `Expert of Http.Response.t * (Eio.Buf_read.t -> Eio.Buf_write.t -> unit)
    (** the head is written, not flushed; then the connection is the function's
    *)
  | `Response of Http.Response.t * string
    (** the head with [content-length] and, unless set, [connection] after the
        request's keep-alive; the body, but not for HEAD *) ]

val respond :
  ?headers:Http.Header.t -> status:Http.Status.t -> string -> response_action

val default_limits : limits
(** - [max_connections = 256]: aiohttp has no bound. A terminal WebSocket holds
      one for its lifetime, and its PTY host connection a second descriptor: at
      most 512 descriptors for them, under the usual soft limit of 1024. Beyond
      it, connections wait in the listen backlog.
    - [head_timeout = 30.]: aiohttp has none (a connection that sent nothing, or
      only a request line, stayed open more than 20 s in a measurement).
    - [keep_alive_timeout = 75.]: [web.run_app]'s [keepalive_timeout].
    - [linger_timeout = 10.]: aiohttp's [lingering_time].
    - [max_drain = 1 MiB]: the server's [client_max_size] ([BODY_MAX]); aiohttp
      reads an unread body without a size bound for [lingering_time].
    - [max_headers = 128], [max_field = 8190]: aiohttp's [max_headers] (Host
      included), and its [max_line_size] and [max_field_size] for the target and
      a value.
    - [max_name = 1024]: stricter than aiohttp, which bounds a name like a
      value. *)

val run :
  clock:_ Eio.Time.clock ->
  ?limits:limits ->
  ?stop:'a Eio.Promise.t ->
  on_error:(exn -> unit) ->
  _ Eio.Net.listening_socket ->
  (Connection.t ->
  Cohttp_eio.Server.conn ->
  Http.Request.t ->
  Cohttp_eio.Body.t ->
  response_action) ->
  'a
(** [limits] defaults to {!default_limits}. A dropped connection's output errors
    are not reported to [on_error], nor a peer's reset or a malformed body. *)

val websocket :
  ?on_end:(Ws_conn.ending -> unit) ->
  clock:_ Eio.Time.clock ->
  Ws_conn.config ->
  Connection.t ->
  Ws_handshake.Client_key.t ->
  (Ws_conn.t -> Ws_close.t) ->
  response_action
(** The 101 for a checked key, then {!Ws_conn.serve} on the connection with
    {!Connection.shutdown} as its [shutdown]; [on_end] receives its result. This
    module does not know what the application needs before the 101: the terminal
    socket's precondition (the PTY host accepted the attachment) is enforced by
    [Term_session], whose only way to a WebSocket application is from an
    attached session. *)
