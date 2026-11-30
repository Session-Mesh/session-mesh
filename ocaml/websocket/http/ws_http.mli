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

    - {b Strict parsing.} As aiohttp 3.14 with its C parser (llhttp) on the same
      bytes, measured: these get a 400 and the end of the connection before any
      handler, so no byte after them is read as a request. The request line: a
      method that is not one of llhttp's HTTP methods, or [CONNECT] (stricter:
      aiohttp answers 404); a target with a byte that is not visible ASCII, or
      that is not in origin form, asterisk form or absolute form
      ([letters://host...]). The head, checked before cohttp parses it: a line
      not ending with CRLF; a field name that is not a token (a folded line has
      a blank in its name); a control character but tab in a value. The framing
      of the body, decided once from the head (RFC 9112, section 6.3): both
      [Transfer-Encoding] and [Content-Length]; [Content-Length] repeated, or
      not decimal digits, or above 18 digits once its leading zeros are removed;
      [Transfer-Encoding] repeated, or whose last coding is not its only
      [chunked] (a tab after it included: its raw value is used); no [Host] in
      HTTP/1.1, or [Host] repeated. A chunked body: a size above 16 hexadecimal
      digits once its leading zeros are removed; extensions other than [;name],
      [;name=token], [;name="quoted"] with no blank; no CRLF after a chunk's
      data; a trailer line that is not a valid field line of at most [max_field]
      bytes, or [Content-Length], [Transfer-Encoding] or [Host], or more than
      [max_headers] fields with the head's; anything but CRLF after the
      trailers. Trailers are then ignored. Up to 64 bytes of empty lines before
      the request line are ignored (RFC 9112, section 2.2), as aiohttp does.
    - {b Expect.} In HTTP/1.1, the first [Expect] field (its raw value) is
      ignored when empty, answered with [100 Continue] before the body is read
      when it is [100-continue] in any case, and answered with 417 otherwise,
      without calling the handler; the connection then goes on.
    - {b Body.} In {!Buffered} mode (the default), read before the handler, up
      to [max_body] (+ 1) bytes (not after a 417): a body malformed within them
      gets the 400 above before any handler, an incomplete one ends the
      connection without a response. Handlers read it with {!Body.read}. A
      chunked body malformed beyond them is found by the handler's {!Body.read}
      (then the 400 whatever the handler answers), or, when the handler does not
      read it, after its response by the skipping below, which ends the
      connection. In {!Streamed} mode, chosen per request by [run]'s
      [body_mode], the handler runs once the head is read and reads the body
      piece by piece ({!Body.read_piece}): at most [max] bytes in all, and each
      piece within [body_timeout].
    - {b Unread body.} After a [`Response], what is left of the body is read and
      discarded, at most [max_drain] bytes of payload within [linger_timeout],
      before the next request is read. A larger or slower body, or a malformed
      chunked body, ends the connection.
    - {b Responses.} A [`Response] is framed by its length alone: a
      [Transfer-Encoding] the handler set is not sent; a 1xx, 204 or 304 has no
      [Content-Length] and no body (as aiohttp). A [Connection] field of the
      response with a [close] token (any case) ends the connection after it, as
      one of the request does.
    - {b Bounds of the head.} At most [max_headers] field lines; a target and a
      field value of at most [max_field] bytes; a field name of at most
      [max_name] bytes. Beyond them: 400, then the end of the connection. The
      input buffer holds at most the longest head these bounds allow.
    - {b Timeouts.} The head of the first request must be complete
      [head_timeout] after the accept (one deadline for the whole head, which
      bytes sent slowly do not move). Between requests, the next one's first
      byte must come within [keep_alive_timeout], and its head within
      [head_timeout] after it; the body [body_timeout] after its head (one
      deadline too, for the read before the handler and the handler's
      {!Body.read} together). The handler and an upgraded connection run without
      the head and keep-alive timeouts. A timeout ends the connection without a
      response.
    - {b Connections.} At most [max_connections] at a time: no more is accepted
      until one ends (they wait in the listen backlog). A connection is unproven
      until a handler {!Connection.promote}s it. At most
      [max_connections - reserved] unproven connections: a new connection drops
      the oldest unproven one when they are that many, so the [reserved] places
      are left to promoted connections and a flood of connections that prove
      nothing cannot keep a promoted one, nor a new one that proves itself on
      its first request, out. At most [max_unproven_per_peer] unproven
      connections per peer that [peer_key] names: beyond, a new one is closed at
      once, without a response.
    - {b Upgrade.} After an [`Expert] response the connection is the handler's
      and no further request is read on it. The new protocol's bytes follow the
      request, so an [`Expert] response to a request whose body was not read to
      its end (beyond [max_body], unread by the handler) is not written: 400 and
      the end of the connection instead, its function never runs.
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

  val promote : t -> unit
  (** The handler proved who is on this connection (the front: the owner): it
      leaves the unproven pool for good, is never dropped to make room, and no
      longer counts for its peer. Idempotent. *)

  val proven : t -> bool
end

type limits = {
  max_connections : int;
  reserved : int;  (** places only promoted connections can take *)
  max_unproven_per_peer : int;
  head_timeout : float;  (** seconds *)
  keep_alive_timeout : float;  (** seconds *)
  linger_timeout : float;  (** seconds *)
  body_timeout : float;  (** seconds *)
  max_body : int;  (** bytes *)
  max_drain : int;  (** bytes *)
  max_headers : int;
  max_field : int;  (** bytes *)
  max_name : int;  (** bytes *)
}

type stream_end = [ `Reusable | `Close ]

type response_action =
  [ `Expert of Http.Response.t * (Eio.Buf_read.t -> Eio.Buf_write.t -> unit)
    (** the head is written, not flushed; then the connection is the function's
        (only after a body read to its end: see Upgrade above) *)
  | `Response of Http.Response.t * string
    (** the head with [content-length] (none for 1xx, 204 and 304), without
        [transfer-encoding], and, unless set, [connection] after the request's
        keep-alive; the body, but not for HEAD, 1xx, 204 and 304 *)
  | `Stream of Eio.Buf_read.t -> Eio.Buf_write.t -> stream_end
    (** the function writes the whole response, head and body, with its own
        framing, flushing as it goes; [`Reusable] when the response ended where
        its framing says, so the next request may be read (after the request's
        unread body, as for [`Response]); [`Close] ends the connection after a
        flush. The input is the connection's: the function may read it only once
        the request's body is finished (to see the peer's end of input, or to
        relay an upgraded connection before returning [`Close]). *) ]

(** How a request's body reaches its handler. *)
type body_mode =
  | Buffered
      (** read up to [max_body] (+ 1) bytes before the handler runs: a body
          malformed within them is answered with 400 and the handler never runs;
          beyond them, see Body above *)
  | Streamed of { max : int }
      (** not read before the handler, which reads it as it comes with
          {!Body.read_piece}; for a handler that relays the body (the front's
          proxy). [max] bounds the whole body *)

(** The body of a request. *)
module Body : sig
  type t

  type error =
    [ `Too_large  (** more than [max] bytes *)
    | `Malformed  (** a chunked body aiohttp refuses *)
    | `Incomplete
      (** not complete within [body_timeout], or the end of input *) ]

  val read : ?max:int -> t -> (string, error) result
  (** The whole body, at most [max] bytes ([max_body] by default), before the
      body's deadline ([body_timeout] after the head) for what was not read
      before the handler. Idempotent.
      {post after [Error e], whatever response the handler returns, the
      server answers [`Too_large] with 413 (then skips the rest of the body
      as after any response), [`Malformed] with 400 and the end of the
      connection, and ends the connection without a response on
      [`Incomplete].} *)

  val read_piece : t -> Cstruct.t -> (int, error) result
  (** The next bytes of the body into the buffer, [Ok 0] at its end (where its
      framing says, trailers checked).
      {b Streamed:} each call waits at most [body_timeout] for its bytes
      ([`Incomplete] after it, or at the end of input before the end of the
      body); more than [max] bytes in all is [`Too_large]; a chunked body
      aiohttp refuses is [`Malformed]. After one piece, {!read} answers
      [`Incomplete]: the pieces given are not kept.
      {b Buffered:} the body read before the handler, or [`Too_large] when it
      was larger than [max_body].
      {post an [Error] is final: every later call returns it, and the
      connection is not reused after [`Malformed] or [`Incomplete]. The
      server writes no response for these errors after a [`Stream]: the
      stream function answers.} *)
end

val respond :
  ?headers:Http.Header.t -> status:Http.Status.t -> string -> response_action

val default_limits : limits
(** - [max_connections = 256]: aiohttp has no bound. A terminal WebSocket holds
      one for its lifetime, and its PTY host connection a second descriptor: at
      most 512 descriptors for them, under the usual soft limit of 1024. Beyond
      it, connections wait in the listen backlog.
    - [reserved = 0], [max_unproven_per_peer = max_int]: no place is reserved,
      no peer is capped.
    - [head_timeout = 30.]: aiohttp has none (a connection that sent nothing, or
      only a request line, stayed open more than 20 s in a measurement).
    - [keep_alive_timeout = 75.]: [web.run_app]'s [keepalive_timeout].
    - [linger_timeout = 10.]: aiohttp's [lingering_time].
    - [body_timeout = 30.]: aiohttp has none.
    - [max_body = 1 MiB]: the server's [client_max_size] ([BODY_MAX]).
    - [max_drain = 1 MiB] of payload: aiohttp reads an unread body without a
      size bound for [lingering_time].
    - [max_headers = 128], [max_field = 8190]: aiohttp's [max_headers] (Host
      included), and its [max_line_size] and [max_field_size] for the target and
      a value.
    - [max_name = 1024]: stricter than aiohttp, which bounds a name like a
      value. *)

val run :
  clock:_ Eio.Time.clock ->
  ?limits:limits ->
  ?body_mode:(Http.Request.t -> body_mode) ->
  ?peer_key:(Eio.Net.Sockaddr.stream -> string option) ->
  ?stop:'a Eio.Promise.t ->
  on_error:(exn -> unit) ->
  _ Eio.Net.listening_socket ->
  (Connection.t ->
  Cohttp_eio.Server.conn ->
  Http.Request.t ->
  Body.t ->
  response_action) ->
  'a
(** [limits] defaults to {!default_limits}, [body_mode] to [Buffered] for every
    request (an [`Expert] response needs the body read to its end: see Upgrade
    above), [peer_key] (the peer a connection counts for in
    [max_unproven_per_peer], [None] for a peer that is not capped) to [None]. A
    dropped connection's output errors are not reported to [on_error], nor a
    peer's reset or a malformed body. *)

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
