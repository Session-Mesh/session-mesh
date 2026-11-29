(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** cohttp-eio's server loop, with a handle on each TCP connection.

    [Cohttp_eio.Server.run] gives a handler no way to end its connection: after
    an [`Expert] handler returns, [Buf_write.with_flow] flushes what is still
    buffered, which never ends for a peer that stopped reading. {!run} is the
    same loop ([Eio.Net.run_server], one switch per connection,
    [Cohttp_eio.Server.callback]) with two differences: each request gets the
    {!Connection.t} it came on, whose {!Connection.drop} shuts the socket down
    (the pending output is abandoned, and the next read of the loop sees the end
    of input, so no further request is read on it); and the input buffer is
    bounded ([max_buffer]; cohttp-eio uses [max_int]). *)

module Connection : sig
  type t

  val shutdown : t -> [ `Send | `All ] -> unit
  (** Shut the socket down for sending, or in both directions (then the
      connection is dropped). Nothing after a drop. *)

  val drop : t -> unit
  (** [shutdown t `All]. *)

  val dropped : t -> bool
end

val run :
  ?max_connections:int ->
  ?stop:'a Eio.Promise.t ->
  ?max_buffer:int ->
  on_error:(exn -> unit) ->
  _ Eio.Net.listening_socket ->
  (Connection.t ->
  Cohttp_eio.Server.conn ->
  Http.Request.t ->
  Cohttp_eio.Body.t ->
  Cohttp_eio.Server.response_action) ->
  'a
(** [max_buffer] (default 64 KiB) bounds one line of the request head; a longer
    one ends the connection. A dropped connection's output errors are not
    reported to [on_error]. *)

val websocket :
  ?on_end:(Ws_conn.ending -> unit) ->
  clock:_ Eio.Time.clock ->
  Ws_conn.config ->
  Connection.t ->
  Ws_handshake.Client_key.t ->
  (Ws_conn.t -> Ws_close.t) ->
  Cohttp_eio.Server.response_action
(** The 101 for a checked key, then {!Ws_conn.serve} on the connection with
    {!Connection.shutdown} as its [shutdown]; [on_end] receives its result. *)
