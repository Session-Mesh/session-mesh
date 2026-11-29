(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Design spike: the shape of an OCaml web server for Session Mesh on
    cohttp-eio, not wired to anything. It serves [GET /login] (public), [GET /],
    [GET /api/ping], [POST /api/logout-all], [GET /ws/<name>] (owner) and
    [GET /api/agent/@self] (session token only), with the order of checks of
    [server.py]: authentication, then Origin and name, then the upgrade, then
    the PTY attachment, and only then the 101.

    Routes are a closed variant; each route's handler is typed by its
    authentication class ({!Web_auth.owner} and so on), so a handler cannot be
    given a request that has not passed that class's check. Every refusal is a
    constructor of {!http_error}, turned into a response in one place. *)

open Web_types

type http_error =
  | Unauthorized  (** 401: no valid credential on /api or /ws *)
  | Login_required  (** 302 to /login: no valid credential on a page *)
  | Foreign_origin  (** 403 *)
  | Invalid_session_name  (** 403, as [ws_term] *)
  | Bad_terminal_request of Term_negotiation.refusal
      (** 400, with the refusal's text; [Websocket_expected] included *)
  | Terminal_unavailable of Term_session.attach_error  (** 404 *)
  | Route_not_found  (** 404 *)

val status_of_error : http_error -> Http.Status.t

module Make (Pty : Term_session.PTY) : sig
  type t

  val create :
    clock:_ Eio.Time.clock ->
    attach_timeout:float ->
    ?ws_config:Ws_conn.config ->
    token:Master_token.t ->
    unit ->
    t
  (** [ws_config] defaults to {!Ws_conn.default_config} (aiohttp's terminal
      socket: 4 MiB messages, heartbeat 25 s, close timeout 10 s). *)
  val generation : t -> Cookie_generation.t

  val logout_all : t -> unit
  (** Raise the cookie generation and close every live terminal WebSocket with
      1008, as [api_logout_all] does. *)

  val close_sockets : t -> unit
  (** Close every live terminal WebSocket with 1012 ["restart"], as
      [close_sockets] does when the server stops. *)

  val live_sockets : t -> int

  val serve :
    t -> [> [> `Generic ] Eio.Net.listening_socket_ty ] Eio.Resource.t -> 'a
end
