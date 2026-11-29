(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type 'r binding = Bind : 'a Route.t * ('a -> 'r) -> 'r binding
type 'r table = (string, 'r binding) Hashtbl.t

let binding_id (Bind (route, _)) = Route.id route

let table bindings =
  let ids = List.map binding_id bindings in
  let registry =
    List.map (fun (Route.Route r) -> Route.id r) Route_registry.all
  in
  let count id = List.length (List.filter (String.equal id) ids) in
  let twice = List.filter (fun id -> count id > 1) registry in
  let unbound =
    List.filter (fun id -> count id = 0) registry
    @ List.filter (fun id -> not (List.mem id registry)) ids
  in
  match (unbound, twice) with
  | _ :: _, _ -> Error (`Unbound unbound)
  | [], _ :: _ -> Error (`Bound_twice (List.sort_uniq String.compare twice))
  | [], [] ->
      let t = Hashtbl.create 160 in
      List.iter (fun b -> Hashtbl.replace t (binding_id b) b) bindings;
      Ok t

let admitted_view = function
  | Auth.Open r -> Auth.view r
  | Auth.Owner_request r -> Auth.view r
  | Auth.Agent_request r -> Auth.view r

let dispatch t admitted =
  let view = admitted_view admitted in
  match
    Route_registry.lookup (Request_view.meth view) (Request_view.path view)
  with
  | Route_registry.No_route -> Error Refusal.Not_found
  | Route_registry.Wrong_method allowed ->
      Error (Refusal.Method_not_allowed allowed)
  | Route_registry.Found (Route.Route route) -> (
      match Hashtbl.find_opt t (Route.id route) with
      | None -> Error Refusal.Not_found
      | Some (Bind (bound, handler)) ->
          (* The class is the bound route's own, so the handler's input type is
             the guard's output type. *)
          Result.map handler (Auth.guard (Route.auth bound) admitted))
