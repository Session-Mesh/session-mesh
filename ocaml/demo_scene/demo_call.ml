(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Board_ids

type failure = Session_replaced | Revision_unavailable | Failed of Demo_store.error

let created_of live name = Option.map (fun m -> (Board_state.Live.identity m).Board_state.Identity.created) (Board_state.Live.resolve live name)

let same a b = match (a, b) with Some x, Some y -> Created.equal x y | None, None -> true | _ -> false

let live_of_rows rows =
  let identity = function
    | `Assoc l -> (
        match (List.assoc_opt "name" l, Option.bind (List.assoc_opt "created" l) Board_json.number) with
        | Some (`String n), Some c when (match List.assoc "created" l with `Bool _ -> false | _ -> true) -> (
            match (Name.of_string n, Created.of_float c) with
            | Some name, Some created -> Some { Board_state.Identity.name; created }
            | _ -> None)
        | _ -> None)
    | _ -> None
  in
  Board_state.Live.of_sessions (List.filter_map identity rows)

let guarded ~list_sessions ~name ~expected op =
  let listed = list_sessions () in
  let before = created_of listed name in
  if (match expected with Some e -> not (same before (Some e)) | None -> false) then Error Session_replaced
  else
    match op listed with
    | Error e -> Error (Failed e)
    | Ok v ->
        let after = created_of (list_sessions ()) name in
        if (not (same after before)) || (match expected with Some e -> not (same after (Some e)) | None -> false) then
          Error Session_replaced
        else Ok v

let optional = function Ok (Some v) -> Ok v | Ok None -> Error Revision_unavailable | Error e -> Error e

let status = function
  | Session_replaced -> (409, "Demo session replaced")
  | Revision_unavailable -> (404, "Demo revision unavailable")
  | Failed e -> (
      let text = Demo_store.error_message e in
      match e with
      | Not_live | Demo_not_found -> (404, text)
      | Invalid _ -> (400, text)
      | Conflict _ -> (409, if text = "" then "Demo version out of date" else text)
      | Capacity -> (507, text)
      | Storage _ -> (503, text))

let small_object limit keys text =
  if String.length text > limit then Error `Too_large
  else
    match Mesh_jsonl_value.decode { Mesh_jsonl_value.max_bytes = limit; max_depth = 128; invalid_utf8 = Reject } (Demo_json.strip_bom text) with
    | Ok (`Assoc l as json) when Board_json.exact_object keys json <> None -> Ok l
    | Ok _ | Error _ -> Error `Invalid

module Restore = struct
  type t = { demo_id : string; version : Yojson.Safe.t; expected_version : Yojson.Safe.t }

  let limit = 256

  let of_body text =
    match small_object limit [ "demo_id"; "version"; "expected_version" ] text with
    | Ok l -> (
        match List.assoc "demo_id" l with
        | `String demo_id -> Ok { demo_id; version = List.assoc "version" l; expected_version = List.assoc "expected_version" l }
        | _ -> Error `Invalid)
    | Error e -> Error e
end

module Open_named = struct
  let limit = 128

  let of_body text =
    match small_object limit [ "demo_id" ] text with
    | Ok [ ("demo_id", `String id) ] -> Ok id
    | Ok _ -> Error `Invalid
    | Error e -> Error e
end

module Response = struct
  let scene = Demo_scene.to_json
  let versions l = `List (List.map (fun r -> `Int (Revision.to_int r)) l)

  let summary_fields (s : Demo_store.summary) =
    [ ("format", `String (Demo_scene.format_name s.format)); ("current", `Int (Revision.to_int s.current)); ("versions", versions s.versions) ]

  let summary s = `Assoc (summary_fields s)
  let named_summary id s = `Assoc (("demo_id", `String (Demo_state.Demo_id.to_string id)) :: summary_fields s)

  let rows l =
    `List
      (List.map
         (fun (r : Demo_store.row) ->
           `Assoc
             [ ("id", `String (match r.id with Legacy -> "legacy" | Named d -> Demo_state.Demo_id.to_string d));
               ("title", `String r.title); ("version", `Int (Revision.to_int r.version)) ])
         l)

  let created (c : Demo_store.created) = `Assoc [ ("id", `String (Demo_state.Demo_id.to_string c.id)); ("scene", scene c.scene) ]

  let archive (a : Demo_store.archive) =
    `Assoc
      ([ ("name", `String (Name.to_string a.name)); ("created", `Float (Created.to_float a.created));
         ("current", `Int (Revision.to_int a.current)); ("revisions", `Int a.revisions) ]
      @ match a.catalog with
        | Some (n, d) -> [ ("demos", `Int n); ("catalog_digest", `String (Demo_store.Digest.to_string d)) ]
        | None -> [])

  let headers format =
    ("Cache-Control", "no-store")
    :: (match Demo_render.frame_sandbox_header format with Some v -> [ ("X-Mesh-Frame-Sandbox", v) ] | None -> [])
end
