(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type transport = Not_sent | Bad_reply | Closed | Timed_out

type t =
  | Transport of transport
  | Refused of string
  | Refused_not_text
  | Unexpected_reply of string

type python_class =
  | Host_not_reached
  | Host_bad_reply
  | Service_unavailable
  | Bad_request
  | Type_error
  | Caller_error

let python_class = function
  | Transport Not_sent -> Host_not_reached
  | Transport Bad_reply -> Host_bad_reply
  | Transport (Closed | Timed_out) -> Service_unavailable
  | Refused _ -> Bad_request
  | Refused_not_text -> Type_error
  | Unexpected_reply _ -> Caller_error

let python_class_name = function
  | Host_not_reached -> "HostNotReached"
  | Host_bad_reply -> "HostBadReply"
  | Service_unavailable -> "HTTPServiceUnavailable"
  | Bad_request -> "HTTPBadRequest"
  | Type_error -> "TypeError"
  | Caller_error -> "CallerError"

let http_status error =
  match python_class error with
  | Host_not_reached | Host_bad_reply | Service_unavailable -> 503
  | Bad_request -> 400
  | Type_error | Caller_error -> 500

let not_responding =
  "ptyhost is not responding (systemctl --user start session-mesh-pty)"

(* aiohttp's body for an exception the handler did not answer itself. *)
let internal_error = "500 Internal Server Error\n\nServer got itself in trouble"

let text = function
  | Transport (Not_sent | Bad_reply | Closed | Timed_out) -> not_responding
  | Refused text -> text
  | Refused_not_text | Unexpected_reply _ -> internal_error

let transport_name = function
  | Not_sent -> "NotSent"
  | Bad_reply -> "ValueError"
  | Closed -> "ConnectionClosed"
  | Timed_out -> "TimeoutError"
