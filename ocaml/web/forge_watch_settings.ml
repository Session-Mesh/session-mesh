(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type account = { host : string; alias : string option }
type selection = Inherit | Explicit of account
type row = string * string option * bool
type project_row = string * string * string option
type data = {
  defaults : (string * string option) list;
  policies : row list;
  projects : project_row list;
}
type t = { path : string; lock : Eio.Mutex.t; sync_dir : Unix.file_descr -> unit }

let supported host = List.mem host [ "github.com"; "gitlab.com" ]
let valid_alias = function
  | None -> true
  | Some alias -> Option.fold ~none:false
      ~some:(fun parsed -> Mesh_forge_watch_api.account_name parsed = alias)
      (Mesh_forge_watch_api.account alias)
let valid_account account = supported account.host && valid_alias account.alias
let valid_project_id id =
  String.length id > 0 && String.length id <= 80
  && String.for_all (function 'a'..'z' | 'A'..'Z' | '0'..'9' | '_' | '-' -> true | _ -> false) id

let empty = { defaults = []; policies = []; projects = [] }
let account_value = function None -> `Null | Some a -> `String a
let fields = function `Assoc xs -> xs | _ -> []

let max_settings_bytes = 262144

let read t =
  try
    let st = Unix.lstat t.path in
    if st.Unix.st_kind <> Unix.S_REG || st.st_uid <> Unix.geteuid ()
       || st.st_perm land 0o077 <> 0 || st.st_size > max_settings_bytes then None
    else
      let raw = In_channel.with_open_bin t.path In_channel.input_all in
      match Mesh_jsonl_value.decode_no_duplicates
              { max_bytes = max_settings_bytes; max_depth = 8; invalid_utf8 = Reject } raw with
      | Ok (`Assoc root) ->
          let parse_account row =
            let row = fields row in
            match List.assoc_opt "host" row, List.assoc_opt "account" row with
            | Some (`String host), Some (`Null) when supported host -> Some (host, None)
            | Some (`String host), Some (`String alias)
              when supported host && valid_alias (Some alias) -> Some (host, Some alias)
            | _ -> None
          in
          let parse_default row =
            let row = fields row in
            match List.assoc_opt "host" row, List.assoc_opt "account" row with
            | Some (`String host), Some account when supported host ->
                (match account with
                | `Null -> Some (host, None)
                | `String alias when valid_alias (Some alias) -> Some (host, Some alias)
                | _ -> None)
            | _ -> None
          in
          let parse_policy row =
            match parse_account row, List.assoc_opt "automatic" (fields row) with
            | Some (host, alias), Some (`Bool value) -> Some (host, alias, value)
            | _ -> None
          in
          let parse_project row =
            let row = fields row in
            match List.assoc_opt "id" row, List.assoc_opt "host" row, List.assoc_opt "account" row with
            | Some (`String id), Some (`String host), Some account
              when valid_project_id id && supported host ->
                (match account with
                | `Null -> Some (id, host, None)
                | `String alias when valid_alias (Some alias) -> Some (id, host, Some alias)
                | _ -> None)
            | _ -> None
          in
          (match List.assoc_opt "schema" root, List.assoc_opt "defaults" root,
                 List.assoc_opt "policies" root, List.assoc_opt "projects" root with
          | Some (`Int 1), Some (`List defaults), Some (`List policies), Some (`List projects) ->
              let defaults = List.map parse_default defaults
              and policies = List.map parse_policy policies
              and projects = List.map parse_project projects in
              if List.for_all Option.is_some defaults && List.for_all Option.is_some policies
                 && List.for_all Option.is_some projects then
                let defaults = List.map Option.get defaults
                and policies = List.map Option.get policies
                and projects = List.map Option.get projects in
                let unique keys = List.length keys = List.length (List.sort_uniq compare keys) in
                if unique (List.map fst defaults)
                   && unique (List.map (fun (h,a,_) -> (h,a)) policies)
                   && unique (List.map (fun (id,_,_) -> id) projects)
                   && List.for_all (fun (id,_,_) -> valid_project_id id) projects
                then Some { defaults; policies; projects } else None
              else None
          | _ -> None)
      | Error _ | Ok _ -> None
  with Unix.Unix_error (Unix.ENOENT, _, _) -> Some empty
     | Unix.Unix_error _ | Sys_error _ -> None

let make_with_sync_dir ~path ~sync_dir = { path; lock = Eio.Mutex.create (); sync_dir }
let make ~path = make_with_sync_dir ~path ~sync_dir:Unix.fsync

let write t data =
  let default_json (host, alias) = `Assoc [ ("host", `String host); ("account", account_value alias) ] in
  let policy_json (host, alias, automatic) =
    `Assoc [ ("host", `String host); ("account", account_value alias); ("automatic", `Bool automatic) ]
  in
  let project_json (id, host, alias) =
    `Assoc [ ("id", `String id); ("host", `String host); ("account", account_value alias) ]
  in
  let document = `Assoc [ ("schema", `Int 1);
      ("defaults", `List (List.map default_json data.defaults));
      ("policies", `List (List.map policy_json data.policies));
      ("projects", `List (List.map project_json data.projects)) ] in
  let raw = Yojson.Safe.to_string document in
  if String.length raw > max_settings_bytes then Error `Unavailable
  else match Launch_settings.atomic_write t.path raw 0o600 with
  | Error _ -> Error `Unavailable
  | Ok () ->
      (* atomic_write synced the file before rename. Persist the directory entry too. *)
      try
        let fd = Unix.openfile (Filename.dirname t.path) [Unix.O_RDONLY; Unix.O_CLOEXEC] 0 in
        Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> t.sync_dir fd);
        Ok ()
      with Unix.Unix_error _ -> Error `Durability_unknown

let defaults t = Eio.Mutex.use_ro t.lock (fun () ->
    Option.map (fun d -> List.map (fun (host, alias) ->
        (host, Option.map (fun alias -> { host; alias }) (Some alias))) d.defaults) (read t))
let default t ~host =
  if not (supported host) then None
  else Eio.Mutex.use_ro t.lock (fun () -> match read t with
    | None -> None
    | Some d -> Some (Option.map (fun alias -> { host; alias }) (List.assoc_opt host d.defaults)))

let routing t ~host =
  if not (supported host) then None
  else Eio.Mutex.use_ro t.lock (fun () ->
      Option.map (fun d ->
          let default = Option.map (fun alias -> { host; alias }) (List.assoc_opt host d.defaults) in
          let projects = List.filter_map (fun (id, stored_host, alias) ->
              if stored_host = host then Some (id, { host; alias }) else None) d.projects in
          (default, projects)) (read t))

let set_default t ~host ~account =
  if not (supported host) || Option.fold ~none:false ~some:(fun a -> not (valid_account a) || a.host <> host) account
  then Error `Invalid
  else Eio.Mutex.use_rw ~protect:true t.lock (fun () ->
      match read t with
      | None -> Error `Unavailable
      | Some d ->
          let next = { d with defaults = (host, Option.bind account (fun a -> a.alias))
              :: List.remove_assoc host d.defaults } in
          write t next)

let with_policy t ~account f =
  if not (valid_account account) then f None
  else Eio.Mutex.use_ro t.lock (fun () ->
      let current = Option.map (fun d ->
          List.find_map (fun (host, alias, value) ->
              if host = account.host && alias = account.alias then Some value else None) d.policies) (read t) in
      f current)

let policy t ~account = with_policy t ~account Fun.id

let has_automatic_policy data =
  List.exists (fun (_, _, automatic) -> automatic) data.policies

let any_automatic t =
  Eio.Mutex.use_ro t.lock (fun () ->
      match read t with
      | Some d -> has_automatic_policy d
      | None -> false)

let references t ~account =
  Eio.Mutex.use_ro t.lock (fun () ->
      Option.map (fun d ->
          List.mem (account.host, account.alias) d.defaults
          || List.exists (fun (host, alias, _) -> host = account.host && alias = account.alias) d.policies
          || List.exists (fun (_, host, alias) -> host = account.host && alias = account.alias) d.projects)
        (read t))

let set_policy ?(on_saved = fun _ -> ()) t ~account ~automatic =
  if not (valid_account account) then Error `Invalid
  else Eio.Mutex.use_rw ~protect:true t.lock (fun () ->
      match read t with
      | None -> Error `Unavailable
      | Some d ->
          let next = { d with policies = (account.host, account.alias, automatic)
              :: List.filter (fun (h,a,_) -> h <> account.host || a <> account.alias) d.policies } in
          match write t next with
          | Error `Unavailable as error -> error
          | (Ok () | Error `Durability_unknown) as result ->
              (* Publish under the same lock so concurrent policy changes cannot
                 reverse the order of the listing's indication. *)
              on_saved (has_automatic_policy next);
              result)

let project t ~project_id ~host =
  if not (valid_project_id project_id) || not (supported host) then None
  else Eio.Mutex.use_ro t.lock (fun () ->
      Option.bind (read t) (fun d ->
          match List.find_opt (fun (id, _, _) -> id = project_id) d.projects with
          | Some (_, stored_host, alias) when stored_host = host -> Some (Explicit { host; alias })
          | Some _ -> None
          | None -> Some Inherit))

let set_project t ~project_id ~host selection =
  let selected = match selection with Inherit -> None | Explicit account -> Some account in
  if not (valid_project_id project_id) || not (supported host)
     || Option.fold ~none:false ~some:(fun account -> not (valid_account account) || account.host <> host) selected
  then Error `Invalid
  else Eio.Mutex.use_rw ~protect:true t.lock (fun () ->
      match read t with
      | None -> Error `Unavailable
      | Some d ->
          let projects = List.filter (fun (id, _, _) -> id <> project_id) d.projects in
          let projects = match selection with
            | Inherit -> projects
            | Explicit account -> (project_id, host, account.alias) :: projects
          in
          write t { d with projects })
