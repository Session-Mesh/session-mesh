(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids

let max_store_bytes = 8 * 1024 * 1024
let max_scenes = 100
let max_demos_per_session = 8
let max_catalogs = 100

type file = Scenes_file | Catalog_file

type storage_failure =
  | Not_private
  | Unavailable
  | Too_big of file
  | Unreadable of file
  | Invalid_storage
  | Invalid_catalog
  | Save_failed of file

let message = function
  | Not_private -> "Demo storage is not private"
  | Unavailable -> "Demo storage unavailable"
  | Too_big Scenes_file -> "Demo storage too large"
  | Too_big Catalog_file -> "Demo catalog too large"
  | Unreadable Scenes_file -> "Demo storage unreadable"
  | Unreadable Catalog_file -> "Demo catalog unreadable"
  | Invalid_storage -> "Invalid demo storage"
  | Invalid_catalog -> "Invalid demo catalog"
  | Save_failed Scenes_file -> "Could not save the demo"
  | Save_failed Catalog_file -> "Could not save the catalog"

module Demo_id = struct
  type t = string

  let of_string s =
    if String.length s = 32 && String.for_all (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) s then Some s
    else None

  let to_string s = s
  let equal = String.equal

  let random () =
    let bytes = In_channel.with_open_bin "/dev/urandom" (fun ic -> Option.get (In_channel.really_input_string ic 16)) in
    let b = Bytes.of_string bytes in
    Bytes.set b 6 (Char.chr (Char.code (Bytes.get b 6) land 0x0f lor 0x40));
    Bytes.set b 8 (Char.chr (Char.code (Bytes.get b 8) land 0x3f lor 0x80));
    String.concat "" (List.init 16 (fun i -> Printf.sprintf "%02x" (Char.code (Bytes.get b i))))
end

module History = struct
  type t = Demo_scene.t list (* oldest first *)

  let limit = 64
  let version (s : Demo_scene.t) = Revision.to_int s.version

  let rec consecutive = function
    | a :: (b :: _ as rest) -> version a + 1 = version b && consecutive rest
    | _ -> true

  let of_list ~first_is_one l =
    match l with
    | [] -> None
    | first :: _ ->
        if List.length l <= limit && consecutive l && ((not first_is_one) || version first = 1) then Some l else None

  let to_list l = l
  let length = List.length
  let latest l = List.nth l (List.length l - 1)
  let find l r = List.find_opt (fun (s : Demo_scene.t) -> Revision.equal s.version r) l
  let versions l = List.map (fun (s : Demo_scene.t) -> s.version) l

  let append l (s : Demo_scene.t) =
    if List.length l >= limit then Error `Full
    else if version s <> version (latest l) + 1 then Error `Not_next
    else Ok (l @ [ s ])
end

type key = string

let key (name : Name.t) (created : Created.t) =
  Demo_json.to_string ~ascii:false (`List [ `String (Name.to_string name); `Float (Created.to_float created) ])

let key_string k = k

type scene_entry = { name : Name.t; created : Created.t; history : History.t }
type catalog_entry = { name : Name.t; created : Created.t; demos : (Demo_id.t * History.t) list }

(* An association list in insertion order: a key replaced keeps its place. *)
let assoc_set l k v = if List.mem_assoc k l then List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) l else l @ [ (k, v) ]

(* ---- decoding ---- *)

let limits = { Mesh_jsonl_value.max_bytes = max_store_bytes; max_depth = 128; invalid_utf8 = Reject }

exception Fail of storage_failure

let fail f = raise (Fail f)

(* Python's [x == 1] for the format field: true and 1.0 equal 1 too. *)
let is_one = function `Int 1 | `Bool true | `Float 1.0 -> true | _ -> false

let fields keys = function
  | `Assoc l when List.length l = List.length keys && List.for_all (fun k -> List.mem_assoc k l) keys -> Some (fun k -> List.assoc k l)
  | _ -> None

(* An int or a float that is not a boolean and is finite. *)
let number = function
  | `Int i -> Some (float_of_int i)
  | `Intlit s -> Option.bind (float_of_string_opt s) (fun f -> if Float.is_finite f then Some f else None)
  | `Float f when Float.is_finite f -> Some f
  | _ -> None

let identity ~invalid get =
  match get "name", Option.bind (number (get "created")) Created.of_float with
  | `String name, Some created -> (
      match Name.of_string name with Some n -> (n, created) | None -> fail invalid)
  | _ -> fail invalid

let revisions_of ~first_is_one json =
  match json with
  | `List l when l <> [] && List.length l <= History.limit -> (
      let scenes = List.map (fun j -> match Demo_scene.of_stored j with Ok s -> s | Error () -> fail Invalid_storage) l in
      match History.of_list ~first_is_one scenes with Some h -> h | None -> fail Invalid_storage)
  | _ -> fail Invalid_storage

let parse file text =
  if String.length text > max_store_bytes then fail (Too_big file);
  match Mesh_jsonl_value.decode limits (Demo_json.strip_bom text) with Ok j -> j | Error _ -> fail (Unreadable file)

let guard f = try Ok (f ()) with Fail e -> Error e

module Scenes = struct
  type t = (key * scene_entry) list

  let empty = []
  let find t k = List.assoc_opt k t
  let mem t k = List.mem_assoc k t
  let count = List.length
  let set t k v = assoc_set t k v
  let remove t k = List.remove_assoc k t
  let to_list t = t

  let decode text =
    guard (fun () ->
        let json = parse Scenes_file text in
        let get = match fields [ "format"; "scenes" ] json with Some g -> g | None -> fail Invalid_storage in
        if not (is_one (get "format")) then fail Invalid_storage;
        match get "scenes" with
        | `Assoc items when List.length items <= max_scenes ->
            List.map
              (fun (k, item) ->
                let g = match fields [ "name"; "created"; "revisions" ] item with Some g -> g | None -> fail Invalid_storage in
                let name, created = identity ~invalid:Invalid_storage g in
                if key name created <> k then fail Invalid_storage;
                (k, { name; created; history = revisions_of ~first_is_one:false (g "revisions") }))
              items
        | _ -> fail Invalid_storage)

  let encode t =
    Demo_json.to_string ~ascii:false
      (`Assoc
        [ ("format", `Int 1);
          ( "scenes",
            `Assoc
              (List.map
                 (fun (k, (e : scene_entry)) ->
                   ( k,
                     `Assoc
                       [ ("name", `String (Name.to_string e.name)); ("created", `Float (Created.to_float e.created));
                         ("revisions", `List (List.map Demo_scene.to_json (History.to_list e.history))) ] ))
                 t) ) ])
end

module Catalogs = struct
  type t = (key * catalog_entry) list

  let empty = []
  let find t k = List.assoc_opt k t
  let count = List.length
  let set t k v = assoc_set t k v
  let remove t k = List.remove_assoc k t
  let to_list t = t

  let decode text =
    guard (fun () ->
        let json = parse Catalog_file text in
        let get = match fields [ "format"; "catalogs" ] json with Some g -> g | None -> fail Invalid_catalog in
        if not (is_one (get "format")) then fail Invalid_catalog;
        match get "catalogs" with
        | `Assoc items when List.length items <= max_catalogs ->
            List.map
              (fun (k, item) ->
                let g = match fields [ "name"; "created"; "demos" ] item with Some g -> g | None -> fail Invalid_storage in
                let name, created = identity ~invalid:Invalid_storage g in
                if key name created <> k then fail Invalid_storage;
                match g "demos" with
                | `Assoc demos when demos <> [] && List.length demos <= max_demos_per_session ->
                    let demos =
                      List.map
                        (fun (id, revs) ->
                          match Demo_id.of_string id with
                          | Some id -> (id, revisions_of ~first_is_one:true revs)
                          | None -> fail Invalid_storage)
                        demos
                    in
                    (k, { name; created; demos })
                | _ -> fail Invalid_storage)
              items
        | _ -> fail Invalid_storage)

  let encode t =
    Demo_json.to_string ~ascii:false
      (`Assoc
        [ ("format", `Int 1);
          ( "catalogs",
            `Assoc
              (List.map
                 (fun (k, (e : catalog_entry)) ->
                   ( k,
                     `Assoc
                       [ ("name", `String (Name.to_string e.name)); ("created", `Float (Created.to_float e.created));
                         ( "demos",
                           `Assoc
                             (List.map
                                (fun (id, h) -> (Demo_id.to_string id, `List (List.map Demo_scene.to_json (History.to_list h))))
                                e.demos) ) ] ))
                 t) ) ])
end
