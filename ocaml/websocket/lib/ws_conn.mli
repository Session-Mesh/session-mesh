(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** One server-side WebSocket connection after the 101, under Eio.

    {b Writes are atomic.} One writer fiber owns the output: it takes whole
    frames ({!Ws_frame.Out.t}) from a bounded queue and appends each to the
    output in one call (no yield inside). It drains frames already queued up to
    64 KiB of copied bytes (one frame may cross that target), then flushes; it
    also flushes immediately when the queue is empty. A sender that is cancelled
    while it waits for room in the queue leaves nothing on the wire. The bytes
    on the wire are therefore always a sequence of complete frames, possibly
    followed by the start of one frame when the connection is dropped
    ({!serve}, step 4), after which nothing more is written.

    {b Memory is bounded}: the decoder holds at most one message
    ([max_message]), one received message waits for the application, and at most
    [queue] frames wait for the writer. The writer copies at most 64 KiB plus
    one frame into its current batch before flushing. A peer that does not read
    blocks {!send}; a peer whose messages are not taken is not read from.

    {b Heartbeat} (aiohttp's [heartbeat=]): when nothing has been received for
    [interval] seconds, a ping is sent; when nothing is received in the
    [interval /. 2.] seconds that follow, the connection is dropped without a
    close frame ([No_pong]). Any received byte counts as activity. *)

type config = {
  max_message : int;  (** bound of one data message, all fragments *)
  heartbeat : float option;  (** [interval] in seconds *)
  close_timeout : float;
      (** how long the closing handshake may take before the connection is
          dropped *)
  queue : int;  (** frames waiting for the writer; at least 1 *)
}

val default_config : config
(** 4 MiB, heartbeat 25 s, close timeout 10 s, queue 4: aiohttp's
    [WebSocketResponse(heartbeat=25, max_msg_size=4 MiB)] in [ws_term]. *)

type t
type incoming = Text of string | Binary of string

(** Why the connection stopped carrying messages. *)
type ending =
  | Peer_closed of Ws_close.received  (** the client sent a close frame *)
  | Violation of Ws_close.t
      (** the client broke the protocol; this code is sent *)
  | Peer_gone  (** end of input, or an input or output error *)
  | No_pong  (** heartbeat expired *)
  | Server_closed of Ws_close.t  (** the application ended it with this code *)

val receive : t -> (incoming, ending) result
(** The next data message; pings are answered and pongs consumed inside. *)

val send : t -> Ws_frame.Out.data Ws_frame.Out.t -> (unit, ending) result
(** Queue one frame. Blocks while the queue is full (backpressure). [Error] when
    the connection was already ending at the call: the frame is not sent. When
    it ends during the call, [Error] does not tell whether the frame was queued,
    and so sent before the close frame, or not: the caller cannot decide from it
    to send the frame again. *)

val ending : t -> ending option

val serve :
  clock:_ Eio.Time.clock ->
  config ->
  input:Eio.Buf_read.t ->
  output:Eio.Buf_write.t ->
  shutdown:([ `Send | `All ] -> unit) ->
  (t -> Ws_close.t) ->
  ending
(** Run the connection: the application function, the reader, the writer and
    the heartbeat. Ends in four steps:
    + the application returns a code, or the connection ends first (then the
      application is cancelled);
    + unless the peer is gone or silent, a close frame is queued: the
      application's code, the violation's code, or 1000 answering the peer's
      close (as aiohttp);
    + the close frame is flushed and, when the server closed first,
      [shutdown `Send] ends its side and the peer's close frame (or end of
      input) is awaited, all within [close_timeout];
    + [shutdown `All] ends the transport, whatever is still unsent.
    {post [shutdown `All] has been called exactly once, every fiber of the
    connection has ended, and the result is the first ending.} *)
