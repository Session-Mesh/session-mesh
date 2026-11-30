(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids
open Demo_state

type conflict = Version | New_demo_not_zero | Session_active | Archive_changed | Catalog_changed
type invalid = Scene of Demo_scene.error | Revision | Demo_id | Identity

type error =
  | Not_live
  | Demo_not_found
  | Invalid of invalid
  | Conflict of conflict
  | Capacity
  | Storage of storage_failure

let error_message = function
  | Not_live -> "Demo session missing"
  | Demo_not_found -> "Demo missing"
  | Invalid (Scene e) -> Demo_scene.error_message e
  | Invalid Revision -> "Invalid demo revision"
  | Invalid Demo_id -> "Invalid demo ID"
  | Invalid Identity -> "Invalid demo identity"
  | Conflict Version -> ""
  | Conflict New_demo_not_zero -> "A new demo starts at revision zero"
  | Conflict Session_active -> "Session still active"
  | Conflict Archive_changed -> "Archive missing or revision changed"
  | Conflict Catalog_changed -> "Catalog missing or changed"
  | Capacity -> "Demo capacity reached"
  | Storage f -> message f

module Submitted = Demo_scene.Submitted

type selector = Legacy | Named of Demo_id.t

let selector_of_string = function
  | "legacy" -> Ok Legacy
  | s -> ( match Demo_id.of_string s with Some id -> Ok (Named id) | None -> Error Demo_id)

type row = { id : selector; title : string; version : Revision.t }
type summary = { format : Demo_scene.format; current : Revision.t; versions : Revision.t list }
type created = { id : Demo_id.t; scene : Demo_scene.t }

module Digest = struct
  type t = string

  let of_string s =
    if String.length s = 64 && String.for_all (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) s then Some s
    else None

  let to_string s = s
end

type archive = {
  name : Name.t;
  created : Created.t;
  current : Revision.t;
  revisions : int;
  catalog : (int * Digest.t) option;
}

module type BACKEND = sig
  type t
  type tx
  type read = Absent | Text of string | Too_big | Unreadable | Not_private

  val locked : t -> (tx -> 'a) -> ('a, storage_failure) result
  val read : tx -> file -> read
  val write : tx -> file -> string -> (unit, unit) result
end

let ( let* ) = Result.bind
let storage r = Result.map_error (fun f -> Storage f) r
let max_safe_integer = (1 lsl 53) - 1

let catalog_digest (c : catalog_entry) =
  let heads =
    List.map (fun (id, h) -> (Demo_id.to_string id, `Int (Revision.to_int (History.latest h).Demo_scene.version))) c.demos
    |> List.sort (fun (a, _) (b, _) -> String.compare a b)
  in
  Digestif.SHA256.to_hex (Digestif.SHA256.digest_string (Demo_json.to_string ~ascii:true (`Assoc heads)))

let summary_of h =
  let latest = History.latest h in
  { format = Demo_scene.format latest; current = latest.version; versions = History.versions h }

let empty_history = Option.get (History.of_list ~first_is_one:false [ Demo_scene.empty ])
let history_of = function Some (e : scene_entry) -> e.history | None -> empty_history

(* [_revision]: an integer from 1 to 2^53 - 1 *)
let revision_claim = function
  | `Int i when i >= 1 && i <= max_safe_integer -> Revision.of_int i
  | _ -> None

let validate submitted = Result.map_error (fun e -> Invalid (Scene e)) (Submitted.validate submitted)

(* The writer must have seen the latest revision. *)
let cas_seen seen ~current =
  match (seen : Demo_scene.Proposal.seen) with
  | Beyond _ -> Error (Conflict Version)
  | Seen expected -> (
      match Revision.advance expected ~current with
      | Ok _ when Revision.to_int current = max_int -> Error Capacity (* the successor would wrap to a negative revision *)
      | Ok next -> Ok next
      | Error `Stale -> Error (Conflict Version))

let cas (p : Demo_scene.Proposal.t) ~current = cas_seen p.seen ~current

let member live name =
  match Board_state.Live.resolve live name with
  | Some m -> Ok (Board_state.Live.identity m)
  | None -> Error Not_live

(* A revision is stored under the same size limit as a submitted scene, and its
   number can add a digit: a scene at the limit must not be saved as a file
   that the next read refuses. *)
let make_checked next body =
  let scene = Demo_scene.make next body in
  if Demo_scene.within_limit scene then Ok scene else Error (Invalid (Scene Too_large))

let append history scene =
  match History.append history scene with
  | Ok h -> Ok h
  | Error `Full -> Error Capacity
  | Error `Not_next -> Error (Storage Invalid_storage)

module Make (B : BACKEND) = struct
  let run b f = match B.locked b f with Ok r -> r | Error e -> Error (Storage e)

  let read_file tx file decode =
    match B.read tx file with
    | Absent -> Ok None
    | Text t -> storage (Result.map Option.some (decode t))
    | Too_big -> Error (Storage (Too_big file))
    | Unreadable -> Error (Storage (Unreadable file))
    | Not_private -> Error (Storage Not_private)

  let load_scenes tx = Result.map (Option.value ~default:Scenes.empty) (read_file tx Scenes_file Scenes.decode)
  let load_catalogs tx = Result.map (Option.value ~default:Catalogs.empty) (read_file tx Catalog_file Catalogs.decode)

  let save tx file text =
    if String.length text > max_store_bytes then Error Capacity
    else match B.write tx file text with Ok () -> Ok () | Error () -> Error (Storage (Save_failed file))

  let save_scenes tx s = save tx Scenes_file (Scenes.encode s)
  let save_catalogs tx c = save tx Catalog_file (Catalogs.encode c)

  let version_claim = function
    | None -> Ok None
    | Some v -> ( match Revision.of_int v with Some r -> Ok (Some r) | None -> Error (Invalid Revision))

  let pick history = function None -> Some (History.latest history) | Some r -> History.find history r

  let get b live name ~version =
    let* version = version_claim version in
    let* id = member live name in
    run b (fun tx ->
        let* scenes = load_scenes tx in
        Ok (pick (history_of (Scenes.find scenes (key id.name id.created))) version))

  let revisions b live name =
    let* id = member live name in
    run b (fun tx ->
        let* scenes = load_scenes tx in
        Ok (summary_of (history_of (Scenes.find scenes (key id.name id.created)))))

  let replace b live name submitted =
    let* proposal = validate submitted in
    let* id = member live name in
    run b (fun tx ->
        let* scenes = load_scenes tx in
        let k = key id.name id.created in
        let entry = Scenes.find scenes k in
        let history = history_of entry in
        let* next = cas proposal ~current:(History.latest history).version in
        let fresh = entry = None in
        let* catalog = if fresh then Result.map (fun c -> Catalogs.find c k) (load_catalogs tx) else Ok None in
        if
          History.length history >= History.limit
          || (fresh && Scenes.count scenes >= max_scenes)
          || (fresh && match catalog with Some c -> List.length c.demos >= max_demos_per_session | None -> false)
        then Error Capacity
        else
          let* saved = make_checked next proposal.body in
          let* history = append history saved in
          let* () = save_scenes tx (Scenes.set scenes k { name = id.name; created = id.created; history }) in
          Ok saved)

  let list_demos b live name =
    let* id = member live name in
    run b (fun tx ->
        let* scenes = load_scenes tx in
        let k = key id.name id.created in
        let row selector h =
          let latest = History.latest h in
          { id = selector; title = (match latest.body with Static { title; _ } | Interactive { title; _ } -> title); version = latest.version }
        in
        let legacy = match Scenes.find scenes k with Some e -> [ row Legacy e.history ] | None -> [] in
        let* catalogs = load_catalogs tx in
        let named = match Catalogs.find catalogs k with Some c -> List.map (fun (d, h) -> row (Named d) h) c.demos | None -> [] in
        Ok (legacy @ named))

  let create_demo b ~new_id live name submitted =
    let* proposal = validate submitted in
    let* next =
      match proposal.seen with
      | Beyond _ -> Error (Conflict New_demo_not_zero)
      | Seen expected -> (
          match Revision.advance expected ~current:Revision.zero with
          | Ok next -> Ok next
          | Error `Stale -> Error (Conflict New_demo_not_zero))
    in
    let* id = member live name in
    run b (fun tx ->
        let* catalogs = load_catalogs tx in
        let k = key id.name id.created in
        let catalog = Catalogs.find catalogs k in
        let demos = match catalog with Some c -> c.demos | None -> [] in
        let* scenes = load_scenes tx in
        if
          List.length demos + (if Scenes.mem scenes k then 1 else 0) >= max_demos_per_session
          || (catalog = None && Catalogs.count catalogs >= max_catalogs)
        then Error Capacity
        else
          let rec fresh () = let d = new_id () in if List.mem_assoc d demos then fresh () else d in
          let demo = fresh () in
          let* saved = make_checked next proposal.body in
          let history = Option.get (History.of_list ~first_is_one:true [ saved ]) in
          let* () =
            save_catalogs tx
              (Catalogs.set catalogs k { name = id.name; created = id.created; demos = demos @ [ (demo, history) ] })
          in
          Ok { id = demo; scene = saved })

  let find_demo catalogs k demo =
    match Catalogs.find catalogs k with
    | None -> None
    | Some c -> Option.map (fun h -> (c, h)) (List.assoc_opt demo c.demos)

  let with_demo c demo history =
    { c with demos = List.map (fun (d, h) -> if Demo_id.equal d demo then (d, history) else (d, h)) c.demos }

  let get_demo b live name ~demo_id ~version =
    match selector_of_string demo_id with
    | Error e -> Error (Invalid e)
    | Ok Legacy -> get b live name ~version
    | Ok (Named demo) ->
        let* version =
          match version with
          | None -> Ok None
          | Some v -> ( match (if v < 1 then None else Revision.of_int v) with Some r -> Ok (Some r) | None -> Error (Invalid Revision))
        in
        let* id = member live name in
        run b (fun tx ->
            let* catalogs = load_catalogs tx in
            match find_demo catalogs (key id.name id.created) demo with
            | None -> Error Demo_not_found
            | Some (_, h) -> Ok (pick h version))

  let update_demo b live name ~demo_id submitted =
    match selector_of_string demo_id with
    | Error e -> Error (Invalid e)
    | Ok Legacy -> replace b live name submitted
    | Ok (Named demo) ->
        let* proposal = validate submitted in
        let* id = member live name in
        run b (fun tx ->
            let* catalogs = load_catalogs tx in
            let k = key id.name id.created in
            match find_demo catalogs k demo with
            | None -> Error Demo_not_found
            | Some (c, h) ->
                let* next = cas proposal ~current:(History.latest h).version in
                if History.length h >= History.limit then Error Capacity
                else
                  let* saved = make_checked next proposal.body in
                  let* h = append h saved in
                  let* () = save_catalogs tx (Catalogs.set catalogs k (with_demo c demo h)) in
                  Ok saved)

  let demo_revisions b live name ~demo_id =
    match Demo_id.of_string demo_id with
    | None -> Error (Invalid Demo_id)
    | Some demo ->
        let* id = member live name in
        run b (fun tx ->
            let* catalogs = load_catalogs tx in
            match find_demo catalogs (key id.name id.created) demo with
            | None -> Error Demo_not_found
            | Some (_, h) -> Ok (demo, summary_of h))

  let restore_demo b live name ~demo_id ~version ~expected_version =
    match Demo_id.of_string demo_id with
    | None -> Error (Invalid Demo_id)
    | Some demo -> (
        match (revision_claim version, revision_claim expected_version) with
        | None, _ | _, None -> Error (Invalid Revision)
        | Some version, Some expected ->
            let* id = member live name in
            run b (fun tx ->
                let* catalogs = load_catalogs tx in
                let k = key id.name id.created in
                match find_demo catalogs k demo with
                | None -> Error Demo_not_found
                | Some (c, h) -> (
                    let* next = cas_seen (Seen (Revision.Expected.of_revision expected)) ~current:(History.latest h).version in
                    match History.find h version with
                    | None -> Error Demo_not_found
                    | Some restored ->
                        if History.length h >= History.limit then Error Capacity
                        else
                          let* saved = make_checked next restored.body in
                          let* h = append h saved in
                          let* () = save_catalogs tx (Catalogs.set catalogs k (with_demo c demo h)) in
                          Ok saved)))

  let archives b =
    run b (fun tx ->
        let* scenes = load_scenes tx in
        let* catalogs = load_catalogs tx in
        let rows = Hashtbl.create 16 in
        let order = ref [] in
        let touch k row = if not (Hashtbl.mem rows k) then order := k :: !order; Hashtbl.replace rows k row in
        List.iter
          (fun (k, (e : scene_entry)) ->
            touch k
              { name = e.name; created = e.created; current = (History.latest e.history).version;
                revisions = History.length e.history; catalog = None })
          (Scenes.to_list scenes);
        List.iter
          (fun (k, (c : catalog_entry)) ->
            let base =
              match Hashtbl.find_opt rows k with
              | Some r -> r
              | None -> { name = c.name; created = c.created; current = Revision.zero; revisions = 0; catalog = None }
            in
            touch k { base with catalog = Some (List.length c.demos, Option.get (Digest.of_string (catalog_digest c))) })
          (Catalogs.to_list catalogs);
        let all = List.rev_map (Hashtbl.find rows) !order in
        Ok
          (List.stable_sort
             (fun (a : archive) (b : archive) ->
               match String.compare (Name.to_string a.name) (Name.to_string b.name) with
               | 0 -> Float.compare (Created.to_float a.created) (Created.to_float b.created)
               | c -> c)
             all))

  let delete_archive b live ~name ~created ~expected_current ~expected_catalog =
    let active =
      match Board_state.Live.resolve live name with
      | Some m -> Created.equal (Board_state.Live.identity m).created created
      | None -> false
    in
    if active then Error (Conflict Session_active)
    else
      run b (fun tx ->
          let* scenes = load_scenes tx in
          let k = key name created in
          let item = Scenes.find scenes k in
          let* catalogs = load_catalogs tx in
          let catalog = Catalogs.find catalogs k in
          let current = match item with Some e -> (History.latest e.history).version | None -> Revision.zero in
          if (item = None && catalog = None) || not (Revision.equal current expected_current) then
            Error (Conflict Archive_changed)
          else
            match (catalog, expected_catalog) with
            | None, Some _ -> Error (Conflict Catalog_changed)
            | Some c, expected when Option.map Digest.to_string expected <> Some (catalog_digest c) ->
                Error (Conflict Catalog_changed)
            | Some _, _ ->
                let* () = save_catalogs tx (Catalogs.remove catalogs k) in
                Ok `Catalog
            | None, None ->
                let* () = save_scenes tx (Scenes.remove scenes k) in
                Ok `Legacy)
end
