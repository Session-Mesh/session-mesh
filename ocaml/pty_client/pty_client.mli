(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The client of the PTY host ([mesh-ptyhost]) for the web server: the port
    of [ptyhost.request], of server.py's [host()] and of [type_into], over
    any transport.

    One connection per request, as [ptyhost.py]: a [C] frame with the
    request ([json.dumps]), one [C] frame back, decoded once
    ({!reply_limits}), then judged and read into the operation's typed
    answer ({!Pty_op.decode}). The whole exchange is bounded by the timeout
    ([REQUEST_TIMEOUT], 5 s; [STOP_AGENT_TIMEOUT], 15 s, for
    [stop_agent_if]).

    The attachment of the terminal WebSocket ([ptyhost.attach_info]) is not
    here: {!Term_attach} and {!Term_session} port it. *)

(** A connection to the host: {!Term_session.PTY}, the transport of the
    terminal WebSocket, plus the half-close [type_into] needs
    ([writer.write_eof()]). *)
module type TRANSPORT = sig
  include Term_session.PTY

  val shutdown_send : conn -> unit
  (** No more frames from this side; the host still writes. Idempotent. *)
end

val unix :
  net:[> [ `Generic | `Unix ] Eio.Net.ty ] Eio.Resource.t ->
  string ->
  (module TRANSPORT)
(** The Unix socket of [mesh-ptyhost] at this path ([ptyhost.SOCK]; the
    caller resolves it). Frame bounds by kind as [ptyhost.read_frame]
    ([D] 8 MiB, others 256 KiB): a larger announced length ends the
    connection before anything is buffered. *)

val request_timeout : float
(** [ptyhost.REQUEST_TIMEOUT]: 5 s. *)

val stop_agent_timeout : float
(** server.py's [STOP_AGENT_TIMEOUT]: 15 s. *)

val reply_limits : Mesh_jsonl_value.limits
(** How a reply payload is decoded, [json.loads] of the frame: at most one
    small frame (256 KiB), UTF-8 required, a repeated key keeps its last
    value. {b Divergences, runtime only:} nesting deeper than 512 levels is
    a [Bad_reply] (Python 3.14 parses it, older Pythons raise
    [RecursionError], a 500; the host refuses requests nested deeper than
    128, so its replies never are); an escaped lone surrogate is read as
    U+FFFD (Python keeps it; the host refuses one in a request); text in
    UTF-16 or UTF-32, which [json.loads] detects on bytes, is a
    [Bad_reply]. A leading UTF-8 BOM is skipped, as [json.loads] does on
    bytes. *)

val decode_reply : string -> (Yojson.Safe.t, Pty_error.transport) result
(** [json.loads] of a reply payload with {!reply_limits}: [Error Bad_reply]
    for what it refuses. *)

val judge : Yojson.Safe.t -> (Yojson.Safe.t, Pty_error.t) result
(** [server.host]'s judgement: an object whose [error] is true is
    [Refused text] when a string, [Refused_not_text] otherwise; any other
    reply passes. *)

(** Why [type_into] failed. *)
type input_error =
  | Input_transport of Pty_error.transport
      (** [OSError], [IncompleteReadError], [TimeoutError], [ValueError] *)
  | Input_refused of Yojson.Safe.t option
      (** [LookupError(reply.get("error"))]: the attach reply's [ok] is not
          true *)
  | Input_not_object
      (** the attach reply is JSON but not an object: [reply.get] raises
          [AttributeError], which [api_push_act] does not catch (500) *)

val input_error_status : input_error -> int
(** 503 ([api_push_act]: [HTTPServiceUnavailable]), 500 for
    {!Input_not_object}. *)

val input_error_text : input_error -> string
(** ["Session unreachable: " ^ str(exc)]. {b Divergence} for
    {!Input_transport}, [str(exc)] is the OS's message in Python; here it is
    the empty text of a timeout or the class name. *)

module Make (T : TRANSPORT) : sig
  val request_json :
    clock:_ Eio.Time.clock ->
    ?timeout:float ->
    Yojson.Safe.t ->
    (Yojson.Safe.t, Pty_error.transport) result
  (** [ptyhost.request]: one exchange, the reply decoded, not judged. For the
      adapters of untyped callers ({!G7b_host.TRANSPORT}, [Host_request])
      until they move to {!call}; new code uses {!call}. *)

  val call :
    clock:_ Eio.Time.clock ->
    ?timeout:float ->
    'a Pty_op.t ->
    ('a, Pty_error.t) result
  (** The operation as server.py sends it: through [host()] (judged), except
      [update_notice] and [update_notes], which call [ptyhost.request]
      directly and read any reply without judging it. [timeout] replaces the
      operation's default. *)

  val type_into :
    clock:_ Eio.Time.clock -> Pty_value.Name.t -> string -> (unit, input_error) result
  (** [type_into]: attach by name without a size, send the bytes in one [D]
      frame, half-close, read until the host hangs up; 5 s in all. *)
end
