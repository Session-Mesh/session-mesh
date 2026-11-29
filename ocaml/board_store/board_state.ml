(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids

type snapshot = { document : Board_document.t; provenance : Provenance.t; at : Instant.t }

module History = struct
  type t = snapshot list

  let limit = 20
  let empty = []

  let rec drop_oldest l = if List.length l > limit then drop_oldest (List.tl l) else l
  let push h s = drop_oldest (h @ [ s ])
  let of_list l = if List.length l <= limit then Some l else None
  let to_list h = h
  let last h = match List.rev h with s :: _ -> Some s | [] -> None
end

type entry = { created : Created.t; document : Board_document.t; history : History.t; provenance : Provenance.t }
type t = (Name.t * entry) list

let empty = []
let find s name = List.find_map (fun (n, e) -> if Name.equal n name then Some e else None) s
let remove s name = List.filter (fun (n, _) -> not (Name.equal n name)) s

let set s name entry =
  if Option.is_some (find s name) then List.map (fun (n, e) -> if Name.equal n name then (n, entry) else (n, e)) s
  else s @ [ (name, entry) ]

let of_boards l = List.fold_left (fun acc (n, e) -> set acc n e) empty l
let to_boards s = s

module Identity = struct
  type t = { name : Name.t; created : Created.t }
end

module Live = struct
  type t = Identity.t list
  type member = Identity.t

  let of_sessions l =
    List.fold_left
      (fun acc (i : Identity.t) ->
        if List.exists (fun (j : Identity.t) -> Name.equal i.name j.name) acc then
          List.map (fun (j : Identity.t) -> if Name.equal i.name j.name then i else j) acc
        else acc @ [ i ])
      [] l

  let resolve t name = List.find_opt (fun (i : Identity.t) -> Name.equal i.name name) t
  let identity m = m

  let entry state (m : member) =
    match find state m.name with
    | Some e when Created.equal e.created m.created -> Some e
    | Some _ | None -> None
end
