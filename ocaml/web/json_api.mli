(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The request and response layer of the front's native routes: the body read
    once under the route's own bound, decoded with the shared decoder
    ([Mesh_jsonl_value]), and the replies and errors written as aiohttp writes
    them for [server.py]'s handlers.

    Native routes keep {!Reverse_proxy.body_mode}'s [Streamed] mode: no byte of
    the body is read before admission, and each route stops at its own bound,
    never at the server's 1 MiB. *)

type json = Yojson.Safe.t

(** {1 The body} *)

type body = private {
  bytes : string;
      (** At most [cap + 1] bytes: one more than the route takes. *)
  ended : bool;
      (** The body was read to its end (its framing's end, trailers checked).
          [false] when the read stopped over the bound or failed. *)
}

val read_body : cap:int -> Ws_http.Body.t -> (body, [ `Unreadable ]) result
(** {post} [Ok] with the first [cap + 1] bytes of the body at most:
    [String.length bytes > cap] says the body is over the bound, whatever its
    full size, and the rest stays unread (the server skips it after the
    response, or ends the connection). [Error] when the body is malformed or
    incomplete within them: the handler then calls nothing and returns
    {!unreadable}, as aiohttp's read raises before the handler goes on. *)

val unreadable : Ws_http.response_action
(** The handler's answer after [Error]: the server replaces it with its 400, or
    ends the connection without a response ({!Ws_http.Body.read_piece}). *)

val over : cap:int -> body -> bool
(** [String.length body.bytes > cap]. *)

(** {1 Decoding} *)

val decode_object :
  max_bytes:int -> string -> ((string * json) list, [ `Invalid ]) result
(** One JSON object, as [json.loads] reads it then [isinstance(body, dict)]: the
    shared decoder with a 128-level depth bound (Python raises [RecursionError]
    near 1000; a deeper body is refused here), text that is not UTF-8 refused.
    The last of a duplicated key wins, at the place of the first. For a closed
    per-route schema, the caller matches the fields. *)

(** {1 Replies} *)

type reply = {
  status : int;
  content_type : string;  (** The whole [Content-Type] value. *)
  cache_control : string option;
  body : string;
}

val text : int -> string -> reply
(** [web.Response(text=..., status=...)] and the [text] of an [HTTPException]:
    [text/plain; charset=utf-8]. *)

val json_response : ?cache_control:string -> int -> string -> reply
(** [web.json_response]: [application/json; charset=utf-8]; the body already
    encoded ([Pyjson.dumps_default] for [json.dumps] defaults). *)

val json_bytes : ?cache_control:string -> int -> string -> reply
(** [web.Response(body=bytes, content_type="application/json")]: no charset. *)

(** The errors [server.py]'s handlers raise, with aiohttp's bodies. *)
type error =
  | Bad_request of string  (** [HTTPBadRequest(text=...)] *)
  | Unauthorized  (** [HTTPUnauthorized()]: ["401: Unauthorized"] *)
  | Unsupported_media_type of string
      (** [HTTPUnsupportedMediaType(text=...)] *)
  | Entity_too_large of { max_size : int }
      (** [HTTPRequestEntityTooLarge(max_size, actual_size)]: aiohttp 3.14
          writes ["Maximum request body size N exceeded."] *)
  | Service_unavailable of string  (** [HTTPServiceUnavailable(text=...)] *)
  | Internal_server_error
      (** an exception the handler did not catch: aiohttp's [handle_error] *)

val error : request:Http.Request.t -> error -> reply
(** The reply aiohttp writes for the error. [Internal_server_error] depends on
    the request's [Accept] (HTML when it holds [text/html]) and closes the
    connection, as [handle_error] does. *)

val respond : ?extra:(string * string) list -> reply -> Ws_http.response_action
(** [extra]: more response fields after the reply's own (a frame's security
    policy, the demo sandbox flags). *)

val respond_watching :
  request:Http.Request.t ->
  body ->
  (disconnected:(unit -> bool) option -> reply) ->
  Ws_http.response_action
(** The reply of a handler that polls the client's connection, as a handler
    reading [request.transport.is_closing()] does. When the body was read to its
    end, [disconnected] becomes true once the client's end of input arrives (a
    half-close or a reset); otherwise it is [None] (the input cannot be watched
    before the body's end). An exception from the handler (other than a
    cancellation) is answered with [error Internal_server_error], as
    [Route_handler.run] answers one outside the stream: the handler returns
    the whole reply, so nothing has been written when it raises. A response
    that cannot be written ends the connection. *)
