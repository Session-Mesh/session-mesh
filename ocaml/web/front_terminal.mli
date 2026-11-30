(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [GET /ws/{name}] ([ws_term]) served by the front with the websocket
    libraries: [server.py] never sees it.

    The order of [ws_term]: the name and [Origin] (403), the query and the
    upgrade ({!Term_negotiation}: 400 with its text), the attachment to the PTY
    host (404), the 101; then the owner check again against the cookie
    generation on disk and the registration for revocation, with nothing that
    yields between them ({!Term_session.Make.admit}), then the relay.

    {b Transitional, runtime only.} [server.py]'s agent-wake dispatcher is not
    told when a browser releases the human input lease (its [trigger]): it
    retries a readiness-deferred wake every second on its own, so such a wake
    can start up to a second later than before. *)

type t

val create :
  clock:_ Eio.Time.clock ->
  pty:(module Term_session.PTY) ->
  ?ws_config:Ws_conn.config ->
  Front_auth.t ->
  t
(** [ws_config] defaults to {!Ws_conn.default_config}. *)

val handle :
  t ->
  sw:Eio.Switch.t ->
  Ws_http.Connection.t ->
  Http.Request.t ->
  Auth.owner Auth.request ->
  Ws_http.response_action
(** {pre} [sw] is the connection's switch (the PTY host connection ends with
    it). *)

val revoke_all : t -> Term_session.revocation -> unit
(** Close every live terminal socket: [Logout] (1008 ["logout"]) after a
    logout-all, [Restart] (1012 ["restart"]) when the front stops. *)

val live : t -> int

val int_param : string option -> int -> int
(** [_int_param(value, default)]: Python's [int()] on ASCII text (blanks
    around, one sign, digits with single underscores between them), clamped
    to 2..1000; [default] otherwise. Stricter: non-ASCII digits give
    [default]. *)
