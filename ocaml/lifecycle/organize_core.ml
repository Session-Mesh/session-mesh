(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Py = Lifecycle_py

type json = Yojson.Safe.t

let clean = Lifecycle_text.clean

type data = {
  folders : string list;
  sessions : (string * json) list;
  order : json list;
  extra : (string * json) list;
}

type loaded = Fresh of data | Valid of data | Corrupt

let empty = { folders = []; sessions = []; order = []; extra = [] }

let rec dedup seen = function
  | [] -> List.rev seen
  | x :: r -> if List.mem x seen then dedup seen r else dedup (x :: seen) r

(* An object's field, replaced in place or appended (Python's dict order). *)
let set_field (obj : json) key v : json =
  match obj with
  | `Assoc l ->
      if List.mem_assoc key l then `Assoc (List.map (fun (k, x) -> if k = key then (k, v) else (k, x)) l)
      else `Assoc (l @ [ (key, v) ])
  | other -> other

let remove_field (obj : json) key : json =
  match obj with `Assoc l -> `Assoc (List.filter (fun (k, _) -> k <> key) l) | other -> other

let set_assoc l key v =
  if List.mem_assoc key l then List.map (fun (k, x) -> if k = key then (k, v) else (k, x)) l else l @ [ (key, v) ]

let normalise_entry (e : json) : json =
  match e with
  | `Assoc _ ->
      List.fold_left
        (fun e key ->
          match Py.get e key with
          | `String s -> set_field e key (match clean s with "" -> `Null | c -> `String c)
          | _ -> e)
        e [ "label"; "folder" ]
  | other -> other

let load source =
  let parsed =
    match source with
    | `Missing -> Some (`Assoc [])
    | `Unreadable -> None
    | `Text text -> Py.decode text
  in
  let shape =
    match parsed with
    | Some (`Assoc pairs) ->
        let typed key ok = match List.assoc_opt key pairs with None -> true | Some v -> ok v in
        if
          typed "folders" (function `List _ -> true | _ -> false)
          && typed "sessions" (function `Assoc _ -> true | _ -> false)
          && typed "order" (function `List _ -> true | _ -> false)
        then Some pairs
        else None
    | _ -> None
  in
  match shape with
  | None -> Corrupt
  | Some pairs ->
      let list key = match List.assoc_opt key pairs with Some (`List l) -> l | _ -> [] in
      let folders =
        list "folders"
        |> List.filter_map (function `String f -> (match clean f with "" -> None | c -> Some c) | _ -> None)
        |> dedup []
      in
      let sessions =
        match List.assoc_opt "sessions" pairs with
        | Some (`Assoc s) -> List.map (fun (k, v) -> (k, normalise_entry v)) s
        | _ -> []
      in
      let extra = List.filter (fun (k, _) -> not (List.mem k [ "folders"; "sessions"; "order" ])) pairs in
      let d = { folders; sessions; order = list "order"; extra } in
      if source = `Missing then Fresh d else Valid d

let to_json d : json =
  `Assoc
    (d.extra
    @ [
        ("folders", `List (List.map (fun f -> `String f) d.folders));
        ("sessions", `Assoc d.sessions);
        ("order", `List d.order);
      ])

let to_text d = Yojson.Safe.pretty_to_string (to_json d)

type live = (string * json) list

let listed_of live name = match List.assoc_opt name live with Some `Null | None -> None | Some c -> Some c

let later created than =
  Py.is_plain_number created && Py.is_plain_number than && Py.gt created than

let kept_entry (entry : json) listed ~read_at =
  let created = Py.get entry "created" in
  match listed with
  | Some l when Py.equal created l || later created l -> true
  | Some l when later l created -> false
  | _ -> (
      match Py.get entry "bound_at" with
      | b when Py.is_plain_number b -> Py.gt b (`Float read_at)
      | _ -> false)

let order_names order = List.filter_map (function `String s -> Some s | _ -> None) order

let forget_dead d live ~read_at =
  let sessions =
    List.filter
      (fun (n, v) -> match v with `Assoc _ -> kept_entry v (listed_of live n) ~read_at | _ -> false)
      d.sessions
  in
  let order = List.filter (function `String n -> List.mem_assoc n sessions | _ -> false) d.order in
  { d with sessions; order }

type meta = { label : json; folder : json; rank : int option }
type view = { view_folders : string list; view_sessions : (string * meta) list }

(* {n: i for i, n in enumerate(order)}: the last place of a repeated name. *)
let rank_of order name =
  let r = ref None in
  List.iteri (fun i n -> match n with `String s when s = name -> r := Some i | _ -> ()) order;
  !r

(* order.index(name): the first place. *)
let index_of order name =
  let rec go i = function
    | [] -> None
    | `String s :: _ when s = name -> Some i
    | _ :: r -> go (i + 1) r
  in
  go 0 order

let view_of d live =
  let meta =
    List.map
      (fun (n, v) -> (n, { label = Py.get v "label"; folder = Py.get v "folder"; rank = rank_of d.order n }))
      d.sessions
  in
  let meta =
    List.fold_left
      (fun meta (n, _) ->
        if List.mem_assoc n meta then meta else meta @ [ (n, { label = `Null; folder = `Null; rank = rank_of d.order n }) ])
      meta live
  in
  { view_folders = d.folders; view_sessions = meta }

let opt_int = function Some i -> `Int i | None -> `Null

let view_to_json v : json =
  `Assoc
    [
      ("folders", `List (List.map (fun f -> `String f) v.view_folders));
      ( "sessions",
        `Assoc
          (List.map
             (fun (n, m) -> (n, `Assoc [ ("label", m.label); ("folder", m.folder); ("rank", opt_int m.rank) ]))
             v.view_sessions) );
    ]

type arrangement = { a_label : json; a_folder : json; a_rank : int option }

let arrangement d ~name ~created =
  match List.assoc_opt name d.sessions with
  | Some (`Assoc _ as e) when Py.equal (Py.get e "created") created ->
      Some { a_label = Py.get e "label"; a_folder = Py.get e "folder"; a_rank = index_of d.order name }
  | _ -> None

let arrangement_to_json a : json =
  `Assoc [ ("label", a.a_label); ("folder", a.a_folder); ("rank", opt_int a.a_rank) ]

(* list.remove: the first occurrence. *)
let remove_first x l =
  let rec go = function [] -> [] | y :: r -> if y = x then r else y :: go r in
  go l

let remove_name name order =
  let rec go = function [] -> [] | `String s :: r when s = name -> r | y :: r -> y :: go r in
  go order

let insert_at i x l =
  let rec go i = function [] -> [ x ] | y :: r as l -> if i <= 0 then x :: l else y :: go (i - 1) r in
  go i l

let valid_rank = function
  | `Int r when r >= 0 -> Some r
  | `Intlit s when String.length s > 0 && s.[0] <> '-' -> Some max_int
  | _ -> None

let carry d ~source:(sname, screated) ~target:(tname, tcreated) ~saved ~now =
  let saved = match saved with `Assoc _ -> saved | _ -> `Assoc [] in
  match List.assoc_opt tname d.sessions with
  | Some (`Assoc _ as current) when Py.equal (Py.get current "created") tcreated -> None
  | _ -> (
      let bound_old =
        match List.assoc_opt sname d.sessions with
        | Some (`Assoc _ as o) when Py.equal (Py.get o "created") screated -> Some o
        | _ -> None
      in
      let old = match bound_old with Some o -> o | None -> saved in
      if not (Py.truthy old) then None
      else
        let text key = match Py.get old key with `String s -> clean s | _ -> "" in
        let label = text "label" and folder = text "folder" in
        let order =
          if tname <> sname && List.mem (`String tname) d.order then remove_name tname d.order else d.order
        in
        (* _carried_rank *)
        let rank, order =
          match (List.mem (`String sname) order, bound_old) with
          | true, Some _ ->
              let r = index_of order sname in
              (r, remove_name sname order)
          | _ -> (valid_rank (Py.get saved "rank"), order)
        in
        let entry =
          `Assoc
            ([
               ("created", tcreated);
               ("bound_at", `Float now);
               ("folder", if folder <> "" && List.mem folder d.folders then `String folder else `Null);
             ]
            @ if label <> "" then [ ("label", `String label) ] else [])
        in
        let sessions = set_assoc d.sessions tname entry in
        let order = if List.mem (`String tname) order then remove_name tname order else order in
        let order =
          match rank with
          | Some r -> insert_at (min r (List.length order)) (`String tname) order
          | None -> order
        in
        Some { d with sessions; order })

(* ---------------------------------------------------------------- ops *)

type op =
  | Rename of { id : string; label : string; expected_created : json option }
  | Move of { id : string; folder : string option; shown : string list option; before : string option; expected_created : json option }
  | Folder_add of string
  | Folder_rename of { old_name : string; new_name : string }
  | Folder_remove of string
  | Folder_move of { name : string; before : string }

type error =
  | Not_an_object
  | Not_a_string of string
  | Not_a_number of string
  | Session_not_found
  | Session_changed
  | Unknown_folder of string
  | Empty_folder_name
  | Unknown_folder_or_empty
  | Folder_exists of string
  | Unknown_folder_plain
  | Unknown_operation of json

let error_message = function
  | Not_an_object -> "JSON object expected"
  | Not_a_string key -> "\xe2\x80\x9c" ^ key ^ "\xe2\x80\x9d must be a string"
  | Not_a_number key -> "\xe2\x80\x9c" ^ key ^ "\xe2\x80\x9d must be a number"
  | Session_not_found -> "Mesh session not found"
  | Session_changed -> "Mesh session changed; refresh and try again"
  | Unknown_folder f -> "Unknown folder: " ^ f
  | Empty_folder_name -> "Empty folder name"
  | Unknown_folder_or_empty -> "Unknown folder or empty name"
  | Folder_exists f -> "The folder \xe2\x80\x9c" ^ f ^ "\xe2\x80\x9d already exists"
  | Unknown_folder_plain -> "Unknown folder"
  | Unknown_operation kind -> "Unknown operation: " ^ Py.str kind

type parsed = { op : (op, error) result }

let string_keys = [ "id"; "label"; "folder"; "before"; "name"; "old"; "new" ]

let parse (raw : json) =
  match raw with
  | `Assoc _ -> (
      match
        List.find_opt (fun k -> match Py.get raw k with `Null | `String _ -> false | _ -> true) string_keys
      with
      | Some key -> Error (Not_a_string key)
      | None ->
          let text key = match Py.get raw key with `String s -> s | _ -> "" in
          let opt key = match Py.get raw key with `String s -> Some s | _ -> None in
          (* str(op.get("id", "")): an explicit null is the text None *)
          let id = match Py.get raw "id" with `String s -> s | _ when Py.mem raw "id" -> "None" | _ -> "" in
          let expected_created =
            match Py.get raw "expected_created" with
            | _ when not (Py.mem raw "expected_created") -> Ok None
            | value when Py.is_plain_number value -> Ok (Some value)
            | _ -> Error (Not_a_number "expected_created")
          in
          let op =
            match Py.get raw "op" with
            | `String "rename" ->
                Result.map (fun expected_created -> Rename { id; label = clean (text "label"); expected_created }) expected_created
            | `String "move" ->
                let shown =
                  match Py.get raw "order" with
                  | `List l when List.for_all (function `String _ -> true | _ -> false) l ->
                      Some (List.filter_map (function `String s -> Some s | _ -> None) l)
                  | _ -> None
                in
                let folder = match clean (text "folder") with "" -> None | f -> Some f in
                Result.map (fun expected_created -> Move { id; folder; shown; before = opt "before"; expected_created }) expected_created
            | `String "folder-add" -> Ok (Folder_add (clean (text "name")))
            | `String "folder-rename" ->
                Ok (Folder_rename { old_name = clean (text "old"); new_name = clean (text "new") })
            | `String "folder-remove" -> Ok (Folder_remove (clean (text "name")))
            | `String "folder-move" -> Ok (Folder_move { name = clean (text "name"); before = clean (text "before") })
            | kind -> Error (Unknown_operation kind)
          in
          Ok { op })
  | _ -> Error Not_an_object

(* _entry: the entry of [name] listed as [created], made when it has none. *)
let ensure_entry d name created =
  match List.assoc_opt name d.sessions with
  | Some (`Assoc _ as e) when later (Py.get e "created") created -> (d, e)
  | Some e when Py.truthy e && Py.equal (Py.get e "created") created -> (d, e)
  | _ ->
      let e = `Assoc [ ("created", created) ] in
      ({ d with sessions = set_assoc d.sessions name e }, e)

type rename_event = { r_name : string; r_created : json; r_old : json; r_new : string }

let apply_op d live { op } =
  let folders = d.folders in
  let session ?expected_created id =
    let matches created = Option.fold ~none:true ~some:(Py.equal created) expected_created in
    match List.assoc_opt id live with
    | None -> Error Session_not_found
    | Some created when not (matches created) -> Error Session_changed
    | Some created ->
        let d, entry = ensure_entry d id created in
        (* A carry can bind a newer entry after the host list was read. *)
        if matches (Py.get entry "created") then Ok (d, entry) else Error Session_changed
  in
  match op with
  | Error e -> Error e
  | Ok (Rename { id; label; expected_created }) -> (
      match listed_of live id with
      | None -> Error Session_not_found
      | Some created when Option.fold ~none:false ~some:(fun expected -> not (Py.equal expected created)) expected_created ->
          Error Session_changed
      | Some _ -> match session id with
      | Error e -> Error e
      | Ok (d, e) ->
          let previous = Py.get e "label" in
          let e = if label <> "" then set_field e "label" (`String label) else remove_field e "label" in
          let d = { d with sessions = set_assoc d.sessions id e } in
          Ok (d, Some { r_name = id; r_created = Py.get e "created"; r_old = previous; r_new = label }))
  | Ok (Move { id; folder; shown; before; expected_created }) -> (
      match session ?expected_created id with
      | Error e -> Error e
      | Ok (d, e) -> (
          match folder with
          | Some f when not (List.mem f folders) -> Error (Unknown_folder f)
          | _ ->
              let e = set_field e "folder" (match folder with Some f -> `String f | None -> `Null) in
              let d = { d with sessions = set_assoc d.sessions id e } in
              let d =
                match shown with
                | None -> d
                | Some shown ->
                    let order = List.filter (fun n -> List.mem_assoc n live) (dedup [] shown) in
                    let d = { d with order = List.map (fun n -> `String n) order } in
                    List.fold_left (fun d n -> fst (ensure_entry d n (List.assoc n live))) d order
              in
              let order = remove_name id d.order in
              let pos =
                match before with
                | Some b -> ( match index_of order b with Some i -> i | None -> List.length order)
                | None -> List.length order
              in
              Ok ({ d with order = insert_at pos (`String id) order }, None)))
  | Ok (Folder_add name) ->
      if name = "" then Error Empty_folder_name
      else Ok ((if List.mem name folders then d else { d with folders = folders @ [ name ] }), None)
  | Ok (Folder_rename { old_name; new_name }) ->
      if (not (List.mem old_name folders)) || new_name = "" then Error Unknown_folder_or_empty
      else if List.mem new_name folders && new_name <> old_name then Error (Folder_exists new_name)
      else
        let folders = List.map (fun f -> if f = old_name then new_name else f) folders in
        let sessions =
          List.map
            (fun (n, e) ->
              (n, if Py.equal (Py.get e "folder") (`String old_name) then set_field e "folder" (`String new_name) else e))
            d.sessions
        in
        Ok ({ d with folders; sessions }, None)
  | Ok (Folder_remove name) ->
      let folders = if List.mem name folders then remove_first name folders else folders in
      let sessions =
        List.map
          (fun (n, e) -> (n, if Py.equal (Py.get e "folder") (`String name) then set_field e "folder" `Null else e))
          d.sessions
      in
      Ok ({ d with folders; sessions }, None)
  | Ok (Folder_move { name; before }) ->
      if not (List.mem name folders) then Error Unknown_folder_plain
      else
        let folders = remove_first name folders in
        let pos =
          let rec go i = function [] -> None | f :: r -> if f = before then Some i else go (i + 1) r in
          match go 0 folders with Some i -> i | None -> List.length folders
        in
        Ok ({ d with folders = insert_at pos name folders }, None)

(* -------------------------------------------------------------- store *)

module type STORE = sig
  type t

  val with_lock : t -> (unit -> 'a) -> 'a
  val read : t -> [ `Missing | `Unreadable | `Text of string ]
  val set_aside : t -> now:float -> unit
  val write : t -> string -> (unit, string) result
end

module type CLOCK = sig
  val now : unit -> float
end

module Make (S : STORE) (C : CLOCK) = struct
  let carry_grace = 30.

  let load_data s =
    match load (S.read s) with
    | Fresh d | Valid d -> d
    | Corrupt ->
        S.set_aside s ~now:(C.now ());
        empty

  let view s ?(prune = true) ?read_at live =
    S.with_lock s (fun () ->
        let d = load_data s in
        let d, written =
          if prune then
            let read_at = match read_at with Some r -> r | None -> C.now () -. carry_grace in
            let pruned = forget_dead d live ~read_at in
            if List.length pruned.sessions <> List.length d.sessions || List.length pruned.order <> List.length d.order
            then (pruned, S.write s (to_text pruned))
            else (pruned, Ok ())
          else (d, Ok ())
        in
        match written with Ok () -> Ok (view_of d live) | Error e -> Error e)

  let arrangement s ~name ~created = arrangement (S.with_lock s (fun () -> load_data s)) ~name ~created

  let carry s ~source ~target ~saved =
    S.with_lock s (fun () ->
        let d = load_data s in
        match carry d ~source ~target ~saved ~now:(C.now ()) with
        | None -> Ok ()
        | Some d -> S.write s (to_text d))

  let apply s raw live =
    match parse raw with
    | Error e -> Error (`Refused e)
    | Ok parsed -> (
        let applied =
          S.with_lock s (fun () ->
              let d = load_data s in
              let d = forget_dead d live ~read_at:(C.now () -. carry_grace) in
              match apply_op d live parsed with
              | Error e -> Error (`Refused e)
              | Ok (d, event) -> (
                  match S.write s (to_text d) with Ok () -> Ok event | Error e -> Error (`Write_failed e)))
        in
        match applied with
        | Error e -> Error e
        | Ok event -> (
            (* Python records the event before this view, whose pruning write may still fail: the change is
               saved, so the event is kept with that failure. *)
            match view s live with Ok v -> Ok (v, event) | Error e -> Error (`View_failed (event, e))))
end
