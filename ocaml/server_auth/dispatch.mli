(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Handlers bound to the routes of {!Route_registry}, each typed by its route's
    auth class, and the dispatch that runs {!Auth.guard} before the handler: a
    handler whose class the request does not satisfy is unreachable. *)

type 'r binding = Bind : 'a Route.t * ('a -> 'r) -> 'r binding
type 'r table

val table :
  'r binding list ->
  ( 'r table,
    [> `Unbound of string list
    | `Bound_twice of string list
    | `Not_registry_route of string list ] )
  result
(** {post} [Ok] when every route of {!Route_registry.all} is bound exactly once
    (routes are told apart by {!Route.id}) and each binding's route is the
    registry's route of that id: same method, HEAD, pattern and class. The
    table keeps the registry's route, so {!dispatch} guards with the
    registry's class whatever route value the caller built.
    {violators} a registry route without a binding; two bindings of one route;
    a binding of a route that is not in the registry (reported as unbound); a
    binding of a route built with {!Route.make} under a registry id but with
    another class, HEAD or pattern ([`Not_registry_route]).
    {violates} [Error] naming the routes: a table is never partial. The
    front server binds a not-yet-migrated route to its proxy handler. *)

val dispatch : 'r table -> Auth.admitted -> ('r, Refusal.t) result
(** {post} the handler's result, for the first registry route that matches the
    admitted request's method and target, after {!Auth.guard} accepted
    the request for that route's class. 404 when no route has the path, 405
    when routes have it under other methods, the guard's refusal otherwise. *)
