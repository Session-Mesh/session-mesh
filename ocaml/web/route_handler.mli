(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** A route the front answers itself instead of forwarding it to [server.py].

    A native handler is declared for one {!Route_registry} route, typed by that
    route's auth class: its input is the proof the class requires (an
    [Auth.owner Auth.request] for an [Owner] route), so a handler written for
    the owner cannot be declared for a session-token or a public route, and
    {!Dispatch} runs {!Auth.guard} before the handler is applied. A {!t} is a
    handler already applied to the proof of the request it answers: it exists
    only for an admitted request on its own route.

    {b pre} none: the proof is the guard's. {b post} the handler runs with the
    request, its connection and its unread body, and returns the response.
    {b violators} a handler for a class other than its route's: a type error. *)

type context = {
  connection : Ws_http.Connection.t;
  request : Http.Request.t;
  body : Ws_http.Body.t;
}

type 'proof handler = 'proof -> context -> Ws_http.response_action

type native =
  | Native : 'proof Route.t * 'proof handler -> native
      (** A registry route and its handler, of the type the route's class gives.
      *)

val id : native -> string
(** {!Route.id} of the route. *)

val variable : 'a Auth.request Route.t -> string -> 'a Auth.request -> string
(** {!Route.variable} of the request a handler of the route received, decoded.
    {pre} [name] is a variable of the route's pattern (the request matched it).
    {violates} [Invalid_argument]: a programming error, answered 500 by {!run}. *)

type t
(** A native handler applied to the request's proof. *)

val binding : native -> (t -> 'r) -> 'r Dispatch.binding
(** The dispatch table's binding of the route: once {!Dispatch} has guarded a
    request for the route's class, the handler is applied to that proof and the
    result given to the function. The only way to build a {!t}. *)

val run : t -> context -> Ws_http.response_action
(** {post} the handler's response; aiohttp's 500 ({!Json_api.error}) when it
    raised, as aiohttp answers an exception its handler did not catch. *)
