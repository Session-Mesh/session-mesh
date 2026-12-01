(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe of tests/front-listing-routes-differential.test.ts
   (MESH_FRONT_LISTING_ROUTES_PROBE). Reads one JSON request on stdin and
   prints the mesh rows after the step, as json.dumps:
   {"op": "history", "mesh": [...], "newest": [[kind, cwd, since, [exclude...], sid], ...]}
   applies Listing_routes.apply_history_identity with history.newest_for
   answering from the table (exclude compared as a sorted list);
   {"op": "routes", "mesh": [...]} applies Listing_routes.apply_opencode_routes. *)

let member k = function `Assoc l -> Option.value ~default:`Null (List.assoc_opt k l) | _ -> `Null
let list = function `List l -> l | _ -> []
let str = function `String s -> s | _ -> ""
let num = function `Int i -> float_of_int i | `Float f -> f | _ -> nan

let () =
  let request = Yojson.Safe.from_channel stdin in
  let mesh = list (member "mesh" request) in
  let result =
    match member "op" request with
    | `String "history" ->
        let table = list (member "newest" request) in
        let newest_for ~kind ~cwd ~since ~exclude =
          let exclude = List.sort compare exclude in
          List.find_map
            (fun row ->
              match list row with
              | [ k; c; s; e; sid ] ->
                  if str k = kind && str c = cwd && num s = since && List.sort compare (List.map str (list e)) = exclude then
                    Some (str sid)
                  else None
              | _ -> None)
            table
        in
        Listing_routes.apply_history_identity newest_for mesh
    | `String "routes" -> Listing_routes.apply_opencode_routes mesh
    | _ -> failwith "op"
  in
  print_endline (Py_json.dumps (`List result))
