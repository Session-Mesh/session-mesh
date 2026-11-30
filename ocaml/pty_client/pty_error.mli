(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Why a PTY host request failed, one constructor per exception class that
    [ptyhost.request] and [server.host] tell apart, each with the HTTP answer
    the routes give for it.

    Two layers, as in the Python: {!transport} is what [ptyhost.request]
    raises (callers such as [_update_notice] catch it themselves); {!t} adds
    [server.host]'s judgement of a reply ([{"error": ...}] is a 400) and the
    typed reading of the answer. *)

(** [ptyhost.request]'s failures. *)
type transport =
  | Not_sent
      (** [ptyhost.NotSent]: the connection failed, nothing was sent (a retry
          is safe). [server.host]: [HostNotReached], 503. *)
  | Bad_reply
      (** [ValueError]: the reply frame is not [C], or its payload is not JSON
          ([json.loads] refuses it, text that is not UTF-8 included).
          [server.host]: [HostBadReply], 503. *)
  | Closed
      (** [OSError] or [asyncio.IncompleteReadError] after the connection was
          made: the host closed or reset it before a whole reply, or announced
          a frame over its bound ([ConnectionError] in [read_frame]), or the
          request was over the frame bound (the host closes on it).
          [server.host]: [HTTPServiceUnavailable], 503. *)
  | Timed_out
      (** [asyncio.TimeoutError]: no whole reply within the timeout (5 s,
          [REQUEST_TIMEOUT], unless the caller passes another).
          [server.host]: [HTTPServiceUnavailable], 503. *)

type t =
  | Transport of transport
  | Refused of string
      (** A reply object whose [error] is a true string: [server.host] raises
          [HTTPBadRequest(text=error)], 400. *)
  | Refused_not_text
      (** A reply object whose [error] is true and not a string:
          [HTTPBadRequest(text=...)] raises [TypeError], 500. *)
  | Unexpected_reply of string
      (** A reply [server.host] lets through, but not of the shape the
          operation's answer has (a listing that is not a list, ...): the
          Python caller fails on it ([TypeError], [KeyError],
          [AttributeError]), 500. The text names what was expected. *)

(** The Python exception class each case is. *)
type python_class =
  | Host_not_reached  (** [server.HostNotReached] *)
  | Host_bad_reply  (** [server.HostBadReply] *)
  | Service_unavailable  (** [web.HTTPServiceUnavailable] *)
  | Bad_request  (** [web.HTTPBadRequest] *)
  | Type_error  (** [TypeError] (aiohttp answers 500) *)
  | Caller_error  (** an exception of the caller's own code (500) *)

val python_class : t -> python_class
val python_class_name : python_class -> string

val http_status : t -> int
(** 503, 400 or 500, as aiohttp answers the exception. *)

val text : t -> string
(** The body text: {!not_responding} for the 503s, the host's error for a
    400, aiohttp's ["500 Internal Server Error\n\nServer got itself in
    trouble"] for the 500s. *)

val not_responding : string
(** ["ptyhost is not responding (systemctl --user start session-mesh-pty)"]. *)

val transport_name : transport -> string
(** For logs and tests. *)
