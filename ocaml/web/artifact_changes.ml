(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type entry = { session : string; created : float; revision : int }

type unrecorded = { owner : string; incarnation : float; at : float }

type t = {
  notify : unit -> unit;
  mutable revision : int;
  mutable everyone : int;
  mutable entries : entry list;  (* newest first, one per incarnation *)
  mutable unrecorded : unrecorded list;  (* the same *)
}

let capacity = 64
let create ~notify = { notify; revision = 0; everyone = 0; entries = []; unrecorded = [] }

let next t =
  t.revision <- t.revision + 1;
  t.revision

let session t ~name ~created =
  let others =
    List.filter
      (fun e -> not (String.equal e.session name && Float.equal e.created created))
      t.entries
  in
  let entries = { session = name; created; revision = next t } :: others in
  t.entries <- List.filteri (fun i _ -> i < capacity) entries;
  (* A page that missed a dropped notice must still read again. *)
  List.iteri
    (fun i (e : entry) -> if i >= capacity then t.everyone <- max t.everyone e.revision)
    entries;
  t.notify ()

let all t =
  t.everyone <- next t;
  t.entries <- [];
  t.notify ()

let unrecorded t ~name ~created ~at =
  let others =
    List.filter
      (fun u -> not (String.equal u.owner name && Float.equal u.incarnation created))
      t.unrecorded
  in
  t.unrecorded <-
    List.filteri (fun i _ -> i < capacity)
      ({ owner = name; incarnation = created; at } :: others);
  t.notify ()

let unrecorded_to_json t =
  `List
    (List.map
       (fun u ->
         `Assoc
           [ ("session", `String u.owner); ("created", `Float u.incarnation); ("at", `Float u.at) ])
       t.unrecorded)

let to_json t =
  let row session created revision =
    `Assoc [ ("session", session); ("created", created); ("revision", `Int revision) ]
  in
  `List
    ((if t.everyone = 0 then [] else [ row `Null `Null t.everyone ])
    @ List.map
        (fun (e : entry) -> row (`String e.session) (`Float e.created) e.revision)
        t.entries)
