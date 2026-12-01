(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module W = Mesh_webpush.Webpush
module N = Mesh_server_state.Notify_watcher

let every = 5.

type deps = {
  owner : Push_owner.t;
  listing : unit -> Yojson.Safe.t option;
  sleep : float -> unit;
  now : unit -> float;
  log : string -> unit;
}

exception Round of string

(* {s["id"]: s for s in data["mesh"] + data["external"]}: the last of an id
   wins *)
let by_id data =
  let rows key =
    match data with
    | `Assoc fields -> (
        match List.assoc_opt key fields with Some (`List l) -> l | _ -> [])
    | _ -> []
  in
  List.fold_left
    (fun acc row ->
      match row with
      | `Assoc fields -> (
          match List.assoc_opt "id" fields with
          | Some (`String id) -> (id, row) :: List.remove_assoc id acc
          | _ -> acc)
      | _ -> acc)
    [] (rows "mesh" @ rows "external")

let round deps watcher =
  match Push_owner.subs deps.owner with
  | [] -> N.empty
  | subs ->
      let data =
        match deps.listing () with
        | Some data -> data
        | None -> raise (Round "the listing could not be read")
      in
      let sessions =
        match N.listing_of_yojson data with
        | Ok sessions -> sessions
        | Error _ -> raise (Round "malformed listing")
      in
      let now =
        match Mesh_server_state.Instant.of_seconds (deps.now ()) with
        | Some now -> now
        | None -> raise (Round "clock")
      in
      let events, next = N.changes watcher ~now sessions in
      let rows = by_id data in
      (try
         List.iter
           (fun (event : N.event) ->
             let session =
               Option.value ~default:(`Assoc [])
                 (List.assoc_opt (N.Session_id.to_string event.id) rows)
             in
             (* deliveries(event, s, subs): the event is closed over *)
             W.deliveries
               ~message:(fun _ detail -> N.wire_to_yojson (N.message event ~detail))
               ~with_actions:(fun message ->
                 Push_owner.issue deps.owner ~message ~session)
               `Null subs
             |> List.iter (fun (message, group) ->
                    ignore (Push_owner.send deps.owner message group)))
           events
       with
      | Eio.Cancel.Cancelled _ as c -> raise c
      | exn -> deps.log ("push watcher: " ^ Printexc.to_string exn));
      next

let run deps =
  let rec loop watcher =
    deps.sleep every;
    let watcher =
      try round deps watcher with
      | Eio.Cancel.Cancelled _ as c -> raise c
      | Round reason ->
          deps.log ("push watcher: " ^ reason);
          watcher
      | exn ->
          deps.log ("push watcher: " ^ Printexc.to_string exn);
          watcher
    in
    loop watcher
  in
  loop N.empty
