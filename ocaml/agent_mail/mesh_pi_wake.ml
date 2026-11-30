(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_mail_ids

let ttl_seconds = 10.0
let max_pending = 256

type item = Notice of { notification_id : Hex32.t; count : int } | Close
type pending = { mutable confirmed : bool; expires : float }

type connection = {
  key : string * float;
  mutable slot : item option;
  mutable pending : (Hex32.t * pending) list;
}

type t = {
  changed : unit -> unit;
  mutable connections : connection list;
  mutable closing : bool;
}

let create ~changed = { changed; connections = []; closing = false }
let key (i : Identity.t) = (Name.to_string i.name, Stamp.to_float i.created)
let find t k = List.find_opt (fun c -> c.key = k) t.connections
let connected t i = find t (key i) <> None

let connect t i =
  if t.closing then Error `Closing
  else if connected t i then Error `Already_connected
  else
    let c = { key = key i; slot = None; pending = [] } in
    t.connections <- t.connections @ [ c ];
    t.changed ();
    Ok c

let take c =
  let item = c.slot in
  c.slot <- None;
  item

let disconnect t c =
  if List.memq c t.connections then
    t.connections <- List.filter (fun x -> x != c) t.connections;
  c.pending <- [];
  t.changed ()

let close t =
  t.closing <- true;
  List.iter (fun c -> c.slot <- Some Close) t.connections

type notified = Not_connected | Not_confirmed | Accepted

let sweep t ~now =
  List.iter
    (fun c ->
      let live, dead =
        List.partition (fun (_, p) -> p.expires > now) c.pending
      in
      if dead <> [] then (
        c.pending <- live;
        List.iter (fun _ -> t.changed ()) dead))
    t.connections

let next_expiry t =
  List.fold_left
    (fun acc c ->
      List.fold_left
        (fun acc (_, p) ->
          match acc with
          | Some a when a <= p.expires -> acc
          | _ -> Some p.expires)
        acc c.pending)
    None t.connections

let notify t ~now ~name ~created ~notification_id ~count =
  sweep t ~now;
  match find t (Name.to_string name, Stamp.to_float created) with
  | None -> Not_connected
  | Some c -> (
      match
        List.find_opt (fun (id, _) -> Hex32.equal id notification_id) c.pending
      with
      | Some (_, p) ->
          if p.confirmed then (
            c.pending <-
              List.filter
                (fun (id, _) -> not (Hex32.equal id notification_id))
                c.pending;
            Accepted)
          else Not_confirmed
      | None ->
          if List.length c.pending >= max_pending then Not_confirmed
          else if c.slot <> None then Not_confirmed
          else (
            c.slot <- Some (Notice { notification_id; count });
            c.pending <-
              c.pending
              @ [
                  ( notification_id,
                    { confirmed = false; expires = now +. ttl_seconds } );
                ];
            Not_confirmed))

let acknowledge t ~now i notification_id =
  sweep t ~now;
  match find t (key i) with
  | None -> false
  | Some c -> (
      match
        List.find_opt (fun (id, _) -> Hex32.equal id notification_id) c.pending
      with
      | None -> false
      | Some (_, p) ->
          p.confirmed <- true;
          t.changed ();
          true)
