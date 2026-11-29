(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type 'r binding = Bind : 'a Route.t * ('a -> 'r) -> 'r binding

(* A handler retyped for the registry's own route: dispatch never sees the
   route value a caller passed. *)
type 'r entry = Entry : 'a Route.t * ('a -> 'r) -> 'r entry
type 'r table = (string, 'r entry) Hashtbl.t

let binding_id (Bind (route, _)) = Route.id route

let registry_route id =
  List.find_opt (fun (Route.Route r) -> String.equal (Route.id r) id)
    Route_registry.all

(* The binding's handler on the registry's route of the same id, when the bound
   route is that route in every respect: method, HEAD, pattern and class. *)
let entry (Bind (bound, handler)) =
  match registry_route (Route.id bound) with
  | None -> None
  | Some (Route.Route route) -> (
      if
        not
          (Http_method.equal (Route.meth route) (Route.meth bound)
          && Bool.equal (Route.head route) (Route.head bound)
          && Route.pattern route = Route.pattern bound)
      then None
      else
        match Auth.same_class (Route.auth route) (Route.auth bound) with
        | Some Type.Equal -> Some (Entry (route, handler))
        | None -> None)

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
  let entries = List.map (fun b -> (binding_id b, entry b)) bindings in
  let forged =
    List.filter_map
      (fun (id, e) -> match e with None -> Some id | Some _ -> None)
      entries
  in
  match (unbound, twice, forged) with
  | _ :: _, _, _ -> Error (`Unbound unbound)
  | [], _ :: _, _ -> Error (`Bound_twice (List.sort_uniq String.compare twice))
  | [], [], _ :: _ -> Error (`Not_registry_route forged)
  | [], [], [] ->
      let t = Hashtbl.create 160 in
      List.iter
        (fun (id, e) ->
          match e with Some e -> Hashtbl.replace t id e | None -> ())
        entries;
      Ok t

let admitted_view = function
  | Auth.Open r -> Auth.view r
  | Auth.Owner_request r -> Auth.view r
  | Auth.Agent_request r -> Auth.view r

let dispatch t admitted =
  let view = admitted_view admitted in
  match
    Route_registry.lookup (Request_view.meth view) (Request_view.target view)
  with
  | Route_registry.No_route -> Error Refusal.Not_found
  | Route_registry.Wrong_method allowed ->
      Error (Refusal.Method_not_allowed allowed)
  | Route_registry.Found (Route.Route route) -> (
      match Hashtbl.find_opt t (Route.id route) with
      | None -> Error Refusal.Not_found
      | Some (Entry (registered, handler)) -> (
          (* Both are the registry's route of this id; the witness only
             carries their (equal) types. The guard takes the registry's
             class. *)
          match Auth.same_class (Route.auth route) (Route.auth registered) with
          | Some Type.Equal ->
              Result.map handler (Auth.guard (Route.auth route) admitted)
          | None -> Error Refusal.Not_found))
