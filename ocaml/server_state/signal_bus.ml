(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Limit = struct
  type t = int

  let of_int n = if n >= 1 then Some n else None
  let to_int n = n
  let default = 256
end

type at = At_int of int | At_float of float
type reference = { id : string; version : int; at : at }

let at_seconds r =
  match r.at with At_int n -> float_of_int n | At_float f -> f

let reference_of_yojson j =
  match Json_obj.of_yojson j with
  | Error _ -> None
  | Ok e
    when not (Json_obj.has_exactly e [ "v"; "type"; "source"; "object"; "at" ])
    ->
      None
  | Ok e -> (
      let get = Json_obj.find e in
      let v_ok =
        match get "v" with
        | Some (`Int 0) | Some (`Float 0.) | Some (`Bool false) -> true
        | _ -> false
      in
      match (get "type", get "source", get "object", get "at") with
      | Some (`String "board.updated"), Some (`String source), Some obj, Some at
        when v_ok -> (
          match Json_obj.of_yojson obj with
          | Ok o when Json_obj.has_exactly o [ "kind"; "id"; "version" ] -> (
              match
                ( Json_obj.find o "kind",
                  Json_obj.find o "id",
                  Json_obj.find o "version" )
              with
              | Some (`String "board"), Some (`String id), Some (`Int version)
                when version >= 0 && String.equal source id -> (
                  match at with
                  | `Int n -> Some { id; version; at = At_int n }
                  | `Float f when Float.is_finite f ->
                      Some { id; version; at = At_float f }
                  | _ -> None)
              | _ -> None)
          | _ -> None)
      | _ -> None)

let reference_to_yojson r =
  `Assoc
    [
      ("v", `Int 0);
      ("type", `String "board.updated");
      ("source", `String r.id);
      ( "object",
        `Assoc
          [
            ("kind", `String "board");
            ("id", `String r.id);
            ("version", `Int r.version);
          ] );
      ("at", match r.at with At_int n -> `Int n | At_float f -> `Float f);
    ]

type error = Invalid_signal

module Make (I : sig
  type t
end) =
struct
  module Ids = Map.Make (String)
  module Seq = Map.Make (Int)

  (* [by_id] and [order] describe the same entries: [order] maps the sequence
     number of each entry's last publication to its id. *)
  type t = {
    limit : int;
    next : int;
    by_id : (int * reference * I.t) Ids.t;
    order : string Seq.t;
  }

  let create limit =
    {
      limit = Limit.to_int limit;
      next = 0;
      by_id = Ids.empty;
      order = Seq.empty;
    }

  let length t = Ids.cardinal t.by_id

  let rec evict t =
    if Ids.cardinal t.by_id <= t.limit then t
    else
      match Seq.min_binding_opt t.order with
      | None -> t
      | Some (s, id) ->
          evict
            {
              t with
              by_id = Ids.remove id t.by_id;
              order = Seq.remove s t.order;
            }

  let remove t id =
    match Ids.find_opt id t.by_id with
    | None -> (t, false)
    | Some (s, _, _) ->
        ( { t with by_id = Ids.remove id t.by_id; order = Seq.remove s t.order },
          true )

  let publish t envelope ~identity =
    match reference_of_yojson envelope with
    | None -> Error Invalid_signal
    | Some r ->
        let t, _ = remove t r.id in
        Ok
          (evict
             {
               t with
               next = t.next + 1;
               by_id = Ids.add r.id (t.next, r, identity) t.by_id;
               order = Seq.add t.next r.id t.order;
             })

  let snapshot t =
    Seq.fold
      (fun _ id acc ->
        match Ids.find_opt id t.by_id with
        | Some (_, r, _) -> r :: acc
        | None -> acc)
      t.order []
    |> List.rev

  let discard t ~signal_type ~kind ~id =
    if String.equal signal_type "board.updated" && String.equal kind "board"
    then remove t id
    else (t, false)

  (* the predicate sees the entries in publication order, as Python walks its
     OrderedDict *)
  let discard_if t predicate =
    let doomed =
      Seq.fold
        (fun _ id acc ->
          match Ids.find_opt id t.by_id with
          | Some (_, r, i) when predicate r i -> id :: acc
          | Some _ | None -> acc)
        t.order []
    in
    (List.fold_left (fun t id -> fst (remove t id)) t doomed, List.length doomed)

  let clear t = { t with by_id = Ids.empty; order = Seq.empty }
end
