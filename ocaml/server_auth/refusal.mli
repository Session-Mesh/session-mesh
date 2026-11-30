(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Every way the front server refuses a request before a handler runs, and the
    one place each becomes a response. A refusal never says which check failed:
    a forged token and a stale one are the same 401. *)

type t =
  | Bad_request  (** 400: a target or [Host] this server does not parse. *)
  | Unauthorized  (** 401: no credential for an [/api] or [/ws] path. *)
  | Redirect_to_login  (** 302 to [/login]: no credential for a page. *)
  | Forbidden  (** 403: a non-GET request from another origin. *)
  | Not_found  (** 404: no route has this path. *)
  | Method_not_allowed of Http_method.t list
      (** 405: routes have this path, under these methods only. *)
  | Service_unavailable
      (** 503: the PTY host's list could not be read to check a session token.
      *)
  | Host_refused of string
      (** 400: the PTY host answered the list with an [error] text;
          [server.host] raises [HTTPBadRequest(text=error)]. The body is the
          text. *)
  | Internal_error
      (** 500: the list reply made [sessionauth] raise ([TypeError]: an [error]
          that is not text, or a reply that is not iterable); aiohttp's
          [handle_error] body, connection closed. *)

type response = {
  status : int;
  headers : (string * string) list;
  body : string;
}

val to_response : t -> response
(** {post} the status, headers and body aiohttp sends for the same refusal:
    [text/plain; charset=utf-8] body ["<status>: <reason>"]; [Location: /login]
    for {!Redirect_to_login}; [Allow] listing the methods for
    {!Method_not_allowed}, sorted and once each, as aiohttp joins its set. *)

val equal : t -> t -> bool
