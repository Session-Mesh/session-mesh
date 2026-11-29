(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The reverse proxy from the front to [server.py] on its Unix socket.

    One backend connection per request, never reused: the request is written
    again from what {!Ws_http} parsed and checked (the head, then the body as
    its framing decoded it), so no byte the client sent can be read by the
    backend as another request. Nothing is buffered without a bound: the
    backend's head is read through a buffer of {!max_backend_head} bytes, and
    each body piece (64 KiB at most) is flushed to the other side before the
    next is read, so a slow reader slows the writer down.

    {b Request.} The method, the target and every field line are passed as
    they came, in their order, except:
    - the hop-by-hop fields ([Connection], [Keep-Alive], [Proxy-Connection],
      [TE], [Trailer], [Transfer-Encoding], [Upgrade]), removed. The names
      [Connection] lists are kept: removing them would let a client hide
      [Origin], [Cookie] or [Authorization] from [server.py]'s own checks.
      For an upgrade ([Upgrade] and the [upgrade] token in [Connection]),
      [Upgrade] is passed as it came and [Connection] is
      [upgrade, close];
    - [X-Forwarded-Host] and [X-Forwarded-Proto], removed unless the client's
      peer is a loopback address. [server.py] believes them only from a
      loopback peer ([_from_loopback]) and, behind the front, takes every
      connection as one ([MESH_FRONT=1]); removing them here keeps its view.
      No [X-Forwarded-*] is added.
    - the framing: [Content-Length] for a body of known length,
      [Transfer-Encoding] as it came (re-chunked) for a chunked one,
      [Connection: close]; the client's version (HTTP/1.0
      or HTTP/1.1).

    {b Response.} The status, reason and fields as the backend wrote them, but
    its hop-by-hop fields; the framing is the front's: [Content-Length] as it
    came, chunked for a body that ends with the backend's chunked framing or
    its end of input (or the end of the connection for an HTTP/1.0 client),
    [Connection] after the request's keep-alive. A 1xx other than 101 is
    skipped. A body that ends before its framing says ends the client's
    connection without the last chunk, so the client sees a truncated
    response, never a complete one.

    {b Upgrade.} A 101 to a request with [Upgrade] is written as the backend
    wrote it (hop-by-hop fields included), then bytes are relayed both ways
    until both sides end; once the backend ends, the client has 10 s to end its
    side.

    {b Bounds.} A read from the backend that waits more than 300 s ends the
    exchange (502 before the head; the end of the client's connection after
    it), so neither a stream nor a tunnel outlives a silent backend.

    {b Errors.} The backend's socket missing or refusing, or ending before a
    complete head: [502] ["502: Bad Gateway"]. A request body that ends before
    its framing says, or is malformed: both connections end, and the backend
    never receives the end of a chunked body. The client's end of input while
    the response is pending ends the backend connection, as aiohttp cancels a
    handler whose client left. *)

val max_backend_head : int
(** 1 MiB. *)

val forward :
  ?on_status:(int -> unit) ->
  net:_ Eio.Net.t ->
  clock:_ Eio.Time.clock ->
  backend:Front_env.Backend_socket.t ->
  pass:Front_auth.pass ->
  Ws_http.Connection.t ->
  Http.Request.t ->
  Ws_http.Body.t ->
  Ws_http.response_action
(** {pre} the request is one {!Ws_http.run} parsed (its head and framing
    checked) and {!Front_auth.admit} admitted (the [pass]; its peer is the one
    the forwarded-field rule reads). A target with a control character or a blank is answered
    [400] here (the backend's parser refuses it too). [on_status] receives
    the status of the backend's final head, before it is relayed. *)
