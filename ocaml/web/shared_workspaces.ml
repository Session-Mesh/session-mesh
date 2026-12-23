(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(* One versioned snapshot per Mesh configuration. Keep the schema closed:
   selection, navigation, launch credentials and Work data never belong here. *)
let limit = 8 * 1024 * 1024
let field name fields = List.assoc_opt name fields
let exact = G5_json.has_exact_keys
let alnum = function 'a'..'z' | 'A'..'Z' | '0'..'9' -> true | _ -> false
let id_char c = alnum c || c = '_' || c = '-'
let id = function
  | Some (`String s) -> s <> "" && String.length s <= 80 && String.for_all id_char s
  | _ -> false

let short s =
  String.length s <= 960 &&
  Array.fold_left (fun n c -> n + if c > 0xffff then 2 else 1) 0 (Py_unicode.code_points s) <= 240

(* Match String.trim() in the browser, including nonbreaking spaces and BOM.
   Mesh_project_values.whitespace is private to the native project codec. *)
let has_title s =
  Array.exists (fun c ->
    not ((c >= 9 && c <= 13) || (c >= 0x2000 && c <= 0x200a) ||
         List.mem c [0x20; 0xa0; 0x1680; 0x2028; 0x2029; 0x202f; 0x205f; 0x3000; 0xfeff]))
    (Py_unicode.code_points s)

let logo = function
  | Some (`String "") -> true
  | Some (`String s) ->
      List.exists (fun prefix ->
        String.starts_with ~prefix s &&
        let data = String.sub s (String.length prefix) (String.length s - String.length prefix) in
        let n = String.length data in
        n > 0 && n <= 131072 && n mod 4 = 0 &&
        match Base64.decode data with
        | Ok bytes -> String.length bytes <= 96 * 1024
        | Error _ -> false)
        ["data:image/png;base64,"; "data:image/jpeg;base64,"; "data:image/webp;base64,"]
  | _ -> false

let work = function
  | Some (`Assoc fields) when exact fields ["kind"; "id"] ->
      (match field "kind" fields, field "id" fields with
      | Some (`String "product"), Some (`String s) ->
          s <> "" && String.length s <= 100 && String.for_all (fun c -> id_char c || c = '.') s
      | Some (`String "project"), Some (`String s) ->
          String.starts_with ~prefix:"P-" s && String.length s >= 4 && String.length s <= 34 &&
          String.for_all (function '0'..'9' | 'A'..'F' | 'a'..'f' -> true | _ -> false)
            (String.sub s 2 (String.length s - 2))
      | _ -> false)
  | _ -> false

let unique rows key =
  let seen = Hashtbl.create 32 in
  List.for_all (fun row -> match key row with
    | Some k when not (Hashtbl.mem seen k) -> Hashtbl.add seen k (); true
    | _ -> false) rows

let override = function
  | `Assoc fields when exact fields ["linked"; "session"] ->
      (match field "linked" fields, field "session" fields with
      | Some (`Bool _), Some (`Assoc session) when exact session ["name"; "created"] ->
          (match field "name" session, field "created" session with
          | Some (`String name), Some ((`Int _ | `Float _) as value) when name <> "" && short name ->
              let created = Yojson.Safe.Util.to_number value in
              if created >= 0. && created <= 9007199254740991. then Some (name, created) else None
          | _ -> None)
      | _ -> None)
  | _ -> None

let profile = function
  | `Assoc fields when id (field "id" fields) && id (field "theme" fields) && logo (field "logo" fields) ->
      let keys = ["id"; "theme"; "title"; "logo"; "account"; "sizeTakeover"] in
      let valid_scope =
        if exact fields ("work" :: "overrides" :: keys) then
          work (field "work" fields) &&
          (match field "overrides" fields with
          | Some (`List rows) -> List.length rows <= 2000 && unique rows override
          | _ -> false)
        else exact fields ("machineId" :: "projectId" :: keys) &&
          id (field "machineId" fields) && id (field "projectId" fields)
      in
      (match field "title" fields, field "account" fields, field "sizeTakeover" fields with
      | Some (`String title), Some (`String account), Some (`String ("auto" | "manual"))
        when short title && has_title title && short account && valid_scope -> field "id" fields
      | _ -> None)
  | _ -> None

let decode raw =
  match Json_api.decode_object ~max_bytes:limit raw with
  | Ok fields when exact fields ["revision"; "profiles"] ->
      (match field "revision" fields, field "profiles" fields with
      | Some (`Int revision), Some (`List rows)
        when revision >= 0 && revision < 9007199254740991 && List.length rows <= 20 && unique rows profile ->
          Some (revision, rows)
      | _ -> None)
  | Ok _ | Error _ -> None

let load path =
  try
    let fd = Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
    let channel = Unix.in_channel_of_descr fd in
    Fun.protect ~finally:(fun () -> close_in_noerr channel) (fun () ->
      let n = In_channel.length channel in
      if n > Int64.of_int limit then None
      else decode (really_input_string channel (Int64.to_int n)))
  with
  | Unix.Unix_error (Unix.ENOENT, _, _) -> Some (0, [])
  | Unix.Unix_error _ | Sys_error _ | End_of_file -> None

let snapshot revision profiles = `Assoc ["revision", `Int revision; "profiles", `List profiles]
let unavailable () = G5_http.exn 503 ~text:"Workspace profiles unavailable"

(* Config_routes holds the front write lock across load, comparison and publication. *)
let handle ~dir command =
  let path = Filename.concat dir "workspaces.json" in
  match load path, command with
  | None, _ -> unavailable ()
  | Some (revision, rows), None -> G5_http.json (snapshot revision rows)
  | Some (revision, _), Some (expected, _) when revision <> expected -> G5_http.exn 409
  | Some (revision, _), Some (_, rows) ->
      let next = snapshot (revision + 1) rows in
      let raw = Yojson.Safe.to_string next in
      if String.length raw > limit then G5_http.exn 413
      else match Launch_settings.atomic_write path raw 0o600 with
        | Ok () -> G5_http.json next
        | Error _ -> unavailable ()
