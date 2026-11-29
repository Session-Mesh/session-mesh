(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_wake_types

let key = "crossSessionInbound"
let settings_bytes = 1024 * 1024
let max_drop_ins = 64
let pointer_bytes = 4096
let project_root_option = "--project-config-root"

type context = {
  managed : Abs_path.t;
  euid : int;
  host_env : string -> string option;
  session_env : (string * string) list;
}

type read_error = Unreadable_file of string
type settings = (string * Yojson.Safe.t) list

exception Unreadable of string

let managed_directory () =
  let dir =
    match Mesh_platform.platform with
    | Mesh_platform.Macos -> "/Library/Application Support/ClaudeCode"
    | Mesh_platform.Linux | Mesh_platform.Other _ -> "/etc/claude-code"
  in
  match Abs_path.of_string dir with Some p -> p | None -> assert false

let default_context ~session_env =
  {
    managed = managed_directory ();
    euid = Unix.geteuid ();
    host_env = Sys.getenv_opt;
    session_env;
  }

(* Python's [env.get(name) or default]: an empty value counts as missing. *)
let nonempty f name =
  match f name with Some "" | None -> None | Some v -> Some v

let usable_no_nul path =
  if String.contains path '\000' then raise (Unreadable path)

let read_all fd limit =
  let buf = Bytes.create (limit + 1) in
  let rec go off =
    if off > limit then off
    else
      match Unix.read fd buf off (limit + 1 - off) with
      | 0 -> off
      | n -> go (off + n)
  in
  let n = go 0 in
  Bytes.sub_string buf 0 n

let object_of_text text origin : settings =
  if String.length text >= 3 && String.sub text 0 3 = "\xef\xbb\xbf" then
    raise (Unreadable origin);
  let limits = { Mesh_jsonl_value.default_limits with max_bytes = max_int } in
  match Mesh_jsonl_value.decode limits text with
  | Ok (`Assoc fields) -> fields
  | Ok _ | Error _ -> raise (Unreadable origin)

let read_settings_exn path : settings option =
  usable_no_nul path;
  match Unix.lstat path with
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> None
  | exception Unix.Unix_error _ -> raise (Unreadable path)
  | _ -> (
      match
        Unix.openfile path [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0
      with
      | exception Unix.Unix_error (Unix.ENOENT, _, _) -> None
      | exception Unix.Unix_error _ -> raise (Unreadable path)
      | fd ->
          Fun.protect
            ~finally:(fun () -> Unix.close fd)
            (fun () ->
              match Unix.fstat fd with
              | exception Unix.Unix_error _ -> raise (Unreadable path)
              | info ->
                  if
                    info.Unix.st_kind <> Unix.S_REG
                    || info.Unix.st_size > settings_bytes
                  then raise (Unreadable path);
                  let data =
                    try read_all fd settings_bytes
                    with Unix.Unix_error _ -> raise (Unreadable path)
                  in
                  if String.length data > settings_bytes then
                    raise (Unreadable path);
                  if not (String.is_valid_utf_8 data) then
                    raise (Unreadable path);
                  Some (object_of_text data path)))

let read_settings path =
  try Ok (read_settings_exn path)
  with Unreadable p -> Error (Unreadable_file p)

(* The managed files in Claude's merge order: the base file, then the drop-ins. *)
let managed_settings ctx : settings option list =
  let dir = Abs_path.to_string ctx.managed in
  let base = read_settings_exn (Filename.concat dir "managed-settings.json") in
  let drop_in = Filename.concat dir "managed-settings.d" in
  let names =
    match Unix.opendir drop_in with
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> []
    | exception Unix.Unix_error _ -> raise (Unreadable drop_in)
    | handle ->
        let rec loop acc =
          match Unix.readdir handle with
          | exception End_of_file -> acc
          | exception Unix.Unix_error _ ->
              Unix.closedir handle;
              raise (Unreadable drop_in)
          | name ->
              let hidden = String.length name > 0 && name.[0] = '.' in
              loop
                (if (not hidden) && Filename.check_suffix name ".json" then
                   name :: acc
                 else acc)
        in
        let names = loop [] in
        Unix.closedir handle;
        List.sort compare names
  in
  if List.length names > max_drop_ins then raise (Unreadable drop_in);
  base
  :: List.map (fun n -> read_settings_exn (Filename.concat drop_in n)) names

(* Every value of [--option value] and [--option=value], in that order. *)
let flag_values argv option =
  let rec spaced = function
    | a :: (b :: _ as rest) ->
        if a = option then b :: spaced rest else spaced rest
    | _ -> []
  in
  let prefix = option ^ "=" in
  let pl = String.length prefix in
  let joined =
    List.filter_map
      (fun a ->
        if String.length a >= pl && String.sub a 0 pl = prefix then
          Some (String.sub a pl (String.length a - pl))
        else None)
      argv
  in
  spaced argv @ joined

let last_is argv option =
  match List.rev argv with a :: _ -> a = option | [] -> false

let command_settings ctx argv ~cwd : settings option =
  let values = flag_values argv "--settings" in
  if last_is argv "--settings" || List.length values > 1 then
    raise (Unreadable "--settings");
  match values with
  | [] -> None
  | value :: _ ->
      let value = Mesh_pycompat.strip value in
      if String.length value > 0 && value.[0] = '{' then
        Some (object_of_text value "--settings")
      else begin
        let expanded = Mesh_pycompat.expanduser ~environ:ctx.host_env value in
        match read_settings_exn (Mesh_pycompat.path_join cwd expanded) with
        | None -> raise (Unreadable value)
        | some -> some
      end

let all_sources = [ "user"; "project"; "local" ]

let sources argv =
  let values = flag_values argv "--setting-sources" in
  if last_is argv "--setting-sources" || List.length values > 1 then
    raise (Unreadable "--setting-sources");
  match values with
  | [] -> all_sources
  | v :: _ ->
      let names =
        List.filter
          (fun s -> s <> "")
          (List.map Mesh_pycompat.strip (String.split_on_char ',' v))
      in
      if not (List.for_all (fun n -> List.mem n all_sources) names) then
        raise (Unreadable "--setting-sources");
      names

let home ctx =
  match nonempty (fun n -> List.assoc_opt n ctx.session_env) "HOME" with
  | Some h -> h
  | None -> Mesh_pycompat.expanduser ~environ:ctx.host_env "~"

let user_settings ctx : settings option =
  let base =
    match
      nonempty (fun n -> List.assoc_opt n ctx.session_env) "CLAUDE_CONFIG_DIR"
    with
    | Some b -> b
    | None -> Filename.concat (home ctx) ".claude"
  in
  if not (Mesh_pycompat.is_absolute base) then raise (Unreadable base);
  read_settings_exn (Filename.concat base "settings.json")

let read_small path =
  match
    Mesh_safe_file.with_regular path (fun fd _ -> read_all fd pointer_bytes)
  with
  | Error _ -> raise (Unreadable path)
  | Ok data ->
      if String.length data > pointer_bytes || not (String.is_valid_utf_8 data)
      then raise (Unreadable path);
      data

let git_entry = ".git"

let lstat_opt path =
  match Unix.lstat path with
  | st -> Some st
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> None
  | exception Unix.Unix_error _ -> raise (Unreadable path)

let repository_root directory =
  let rec up current =
    match lstat_opt (Filename.concat current git_entry) with
    | Some { Unix.st_kind = Unix.S_DIR | Unix.S_REG; _ } -> Some current
    | Some _ -> raise (Unreadable (Filename.concat current git_entry))
    | None ->
        let parent = Filename.dirname current in
        if parent = current then None else up parent
  in
  up directory

let trim = Mesh_pycompat.strip

let canonical_root root =
  let entry = Filename.concat root git_entry in
  match (Unix.lstat entry).Unix.st_kind with
  | Unix.S_DIR -> root
  | _ ->
      let text = trim (read_small entry) in
      let prefix = "gitdir:" in
      let pl = String.length prefix in
      if not (String.length text >= pl && String.sub text 0 pl = prefix) then
        root
      else begin
        let target = trim (String.sub text pl (String.length text - pl)) in
        if target = "" || String.contains target '\000' then
          raise (Unreadable entry);
        let worktree =
          Mesh_pycompat.normpath (Mesh_pycompat.join root target)
        in
        match Unix.lstat (Filename.concat worktree "commondir") with
        | exception Unix.Unix_error (Unix.ENOENT, _, _) -> root
        | _ ->
            let common_text =
              trim (read_small (Filename.concat worktree "commondir"))
            in
            if common_text = "" || String.contains common_text '\000' then
              raise (Unreadable worktree);
            let common =
              Mesh_pycompat.normpath (Mesh_pycompat.join worktree common_text)
            in
            if
              Filename.dirname worktree <> Filename.concat common "worktrees"
              || Filename.basename common <> git_entry
            then raise (Unreadable worktree);
            let back = trim (read_small (Filename.concat worktree "gitdir")) in
            if
              back = ""
              || String.contains back '\000'
              || Mesh_pycompat.realpath (Mesh_pycompat.join worktree back)
                 <> Filename.concat (Mesh_pycompat.realpath root) git_entry
            then raise (Unreadable worktree);
            Filename.dirname common
      end

let owned ctx root =
  let claude_uid =
    match Unix.lstat (Filename.concat root ".claude") with
    | st -> Some st.Unix.st_uid
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> None
  in
  (Unix.stat root).Unix.st_uid = ctx.euid
  && (Unix.lstat (Filename.concat root git_entry)).Unix.st_uid = ctx.euid
  && match claude_uid with None -> true | Some u -> u = ctx.euid

let store_root ctx cwd =
  let cwd = Mesh_pycompat.realpath cwd in
  try
    match repository_root cwd with
    | None -> cwd
    | Some found ->
        let root = Mesh_pycompat.realpath (canonical_root found) in
        if root = cwd || root = Mesh_pycompat.realpath (home ctx) then cwd
        else if owned ctx root then root
        else cwd
  with Unix.Unix_error _ -> raise (Unreadable cwd)

(* The project's settings, tagged with the source they came from. *)
let project_settings ctx allowed cwd : (source * settings option) list =
  if not (List.mem "project" allowed || List.mem "local" allowed) then []
  else begin
    let expanded = Mesh_pycompat.expanduser ~environ:ctx.host_env cwd in
    let physical =
      match Abs_path.of_string expanded with
      | None -> raise (Unreadable "cwd")
      | Some p -> Mesh_pycompat.realpath (Abs_path.to_string p)
    in
    let project =
      if List.mem "project" allowed then
        [
          ( Project,
            read_settings_exn
              (Filename.concat
                 (Filename.concat physical ".claude")
                 "settings.json") );
        ]
      else []
    in
    let local =
      if List.mem "local" allowed then
        let root = store_root ctx physical in
        let folders =
          if root = physical then [ physical ] else [ root; physical ]
        in
        List.map
          (fun f ->
            ( Project_local,
              read_settings_exn
                (Filename.concat
                   (Filename.concat f ".claude")
                   "settings.local.json") ))
          folders
      else []
    in
    project @ local
  end

type inbound = Absent | Value of Setting.t | Invalid

let inbound (s : settings option) =
  match s with
  | None -> Absent
  | Some fields -> (
      match List.filter (fun (k, _) -> k = key) fields with
      | [] -> Absent
      | l -> (
          match Setting.of_json (snd (List.hd (List.rev l))) with
          | Some v -> Value v
          | None -> Invalid))

let bypass = "bypassPermissions"

let bypass_flag argv =
  List.mem "--dangerously-skip-permissions" argv
  || List.mem "--allow-dangerously-skip-permissions" argv
  || List.mem bypass (flag_values argv "--permission-mode")

let bypass_setting (s : settings option) =
  match s with
  | None -> false
  | Some fields -> (
      match List.filter (fun (k, _) -> k = "permissions") fields with
      | [] -> false
      | l -> (
          match snd (List.hd (List.rev l)) with
          | `Assoc p -> (
              match List.filter (fun (k, _) -> k = "defaultMode") p with
              | [] -> false
              | m -> snd (List.hd (List.rev m)) = `String bypass)
          | _ -> false))

let starts_with s p =
  String.length s >= String.length p && String.sub s 0 (String.length p) = p

let evaluate_exn ctx argv cwd : verdict =
  if
    List.exists
      (fun a ->
        a = project_root_option || starts_with a (project_root_option ^ "="))
      argv
  then Typed_notice Moves_project_root
  else begin
    let managed = managed_settings ctx in
    let command = command_settings ctx argv ~cwd in
    let allowed = sources argv in
    let user = if List.mem "user" allowed then user_settings ctx else None in
    let project = project_settings ctx allowed cwd in
    let tiers =
      List.map (fun s -> (Managed, s)) managed
      @ [ (Command_line, command); (User, user) ]
      @ project
    in
    match List.find_opt (fun (_, s) -> inbound s = Invalid) tiers with
    | Some (src, _) -> Typed_notice (Unrecognised_value src)
    | None -> (
        match
          List.find_opt
            (fun (src, s) ->
              List.mem src [ Project; Project_local ]
              && inbound s <> Absent
              && inbound s <> Value Setting.Accept)
            project
        with
        | Some (src, _) -> Typed_notice (Project_tightens src)
        | None -> (
            let chosen =
              List.find_map
                (fun s ->
                  match inbound s with
                  | Value v -> Some v
                  | Absent | Invalid -> None)
                (List.rev managed @ [ command; user ])
            in
            match chosen with
            | Some Setting.Accept -> Delivers_automatically
            | Some s -> Typed_notice (Setting_is s)
            | None ->
                if
                  bypass_flag argv
                  || List.exists (fun (_, s) -> bypass_setting s) tiers
                then Typed_notice Bypass_without_accept
                else Delivers_automatically))
  end

let evaluate ctx ~argv ~cwd =
  match argv with
  | [] -> Typed_notice (Unreadable "argv")
  | _ :: args -> (
      try evaluate_exn ctx args cwd with
      | Unreadable p -> Typed_notice (Unreadable p)
      | Unix.Unix_error (e, _, p) ->
          Typed_notice (Unreadable (p ^ ": " ^ Unix.error_message e))
      | Sys_error m | Failure m | Invalid_argument m ->
          Typed_notice (Unreadable m)
      | Not_found | End_of_file -> Typed_notice (Unreadable "lookup"))

let delivers_automatically ctx ~argv ~cwd =
  match evaluate ctx ~argv ~cwd with
  | Delivers_automatically -> true
  | Typed_notice _ -> false
