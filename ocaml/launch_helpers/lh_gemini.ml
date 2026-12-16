(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Lh_types
open Lh_common

let max_bytes = 1024 * 1024
let tail = " >/dev/null 2>&1 || true"

let private_names =
  [ "settings.json"; "tmp"; "history"; "projects.json"; "state.json" ]

let redirected = [ "trustedFolders.json" ]
let truthy = function Some v when v <> "" -> Some v | Some _ | None -> None

let ends_with suffix s =
  let n = String.length s and m = String.length suffix in
  n >= m && String.sub s (n - m) m = suffix

let is_mesh_hook = function
  | `Assoc fields -> (
      match List.assoc_opt "command" fields with
      | Some (`String command) ->
          let command =
            if ends_with tail command then
              String.sub command 0 (String.length command - String.length tail)
            else command
          in
          ends_with "/mesh-event gemini" command
          || ends_with "/mesh-event' gemini" command
      | Some _ | None -> false)
  | _ -> false

let hook_command (c : config) =
  Launch_shlex.quote (Launch_install.event_helper c.install) ^ " gemini" ^ tail

let timeout_json (c : config) : Yojson.Safe.t =
  match Launch_install.timeout c.install Gemini with
  | Some (Launch_json.Int i) -> `Int i
  | Some (Launch_json.Float f) -> `Float f
  | Some _ | None -> `Null

exception Refused of string

let settings (c : config) user reach =
  try
    let fields =
      match user with
      | `Assoc f -> f
      | _ -> raise (Refused "settings.json is not an object")
    in
    let fields =
      match mesh_servers c Gemini ~reach:(Some reach) ~bridge:None with
      | [] -> fields
      | mesh ->
          let servers =
            match List.assoc_opt "mcpServers" fields with
            | None -> []
            | Some (`Assoc s) -> s
            | Some _ ->
                raise (Refused "Gemini settings: mcpServers is not an object")
          in
          let servers =
            List.fold_left
              (fun servers (s : server) ->
                let env =
                  List.fold_left
                    (fun acc (k, v) -> set k (`String v) acc)
                    (List.map (fun n -> (n, `String ("$" ^ n))) s.identity_env)
                    s.env
                in
                set
                  (Server_name.to_string s.name)
                  (`Assoc
                     [
                       ("command", `String s.command);
                       ("args", `List (List.map (fun arg -> `String arg) s.args));
                       ("env", `Assoc env);
                     ])
                  servers)
              servers mesh
          in
          set "mcpServers" (`Assoc servers) fields
    in
    let hooks =
      match List.assoc_opt "hooks" fields with
      | None -> []
      | Some (`Assoc h) -> h
      | Some _ -> raise (Refused "Gemini settings: hooks is not an object")
    in
    let fields = set "hooks" (`Assoc hooks) fields in
    let mesh_group =
      `Assoc
        [
          ( "hooks",
            `List
              [
                `Assoc
                  [
                    ("type", `String "command");
                    ("command", `String (hook_command c));
                    ("timeout", timeout_json c);
                  ];
              ] );
        ]
    in
    let hooks =
      List.fold_left
        (fun hooks (event, _) ->
          let groups =
            match List.assoc_opt event hooks with
            | None -> []
            | Some (`List g) -> g
            | Some _ ->
                raise (Refused "Gemini settings: a hook event is not a list")
          in
          let kept =
            List.concat_map
              (fun group ->
                match group with
                | `Assoc gf -> (
                    match List.assoc_opt "hooks" gf with
                    | Some (`List inner) when List.exists is_mesh_hook inner
                      -> (
                        match
                          List.filter (fun h -> not (is_mesh_hook h)) inner
                        with
                        | [] -> []
                        | inner -> [ `Assoc (set "hooks" (`List inner) gf) ])
                    | Some _ | None -> [ group ])
                | _ -> [ group ])
              groups
          in
          set event (`List (kept @ [ mesh_group ])) hooks)
        hooks
        (Launch_install.state_hooks c.install Gemini)
    in
    Ok (`Assoc (set "hooks" (`Assoc hooks) fields))
  with Refused m -> Error m

let rec first_constant : Yojson.Safe.t -> string option = function
  | `Float f when Float.is_nan f -> Some "NaN"
  | `Float f when Float.is_integer f || Float.is_finite f -> None
  | `Float f -> Some (if f > 0. then "Infinity" else "-Infinity")
  | `Assoc fields -> List.find_map (fun (_, v) -> first_constant v) fields
  | `List l -> List.find_map first_constant l
  | `Null | `Bool _ | `Int _ | `Intlit _ | `String _ -> None

exception Os of Lh_os_error.t

let read_settings (c : config) path =
  let large =
    Printf.sprintf "settings.json is larger than %d bytes" max_bytes
  in
  match c.sys.open_read path ~max:max_bytes with
  | Error e when Lh_os_error.is Unix.ENOENT e ->
      if is_symlink c.sys path then Error "settings.json is a link to nothing"
      else Ok (`Assoc [])
  | Error _ -> Error "settings.json could not be read"
  | Ok (Directory_fd { fd }) -> raise (Os (Lh_os_error.of_fd Unix.EISDIR fd))
  | Ok Not_regular -> Error "settings.json is not a regular file"
  | Ok (Regular { size; _ }) when size > max_bytes -> Error large
  | Ok (Regular { data; _ }) when String.length data > max_bytes -> Error large
  | Ok (Regular { data; _ }) -> (
      let as_json why =
        Error
          (Printf.sprintf "settings.json could not be read as JSON (%s)" why)
      in
      if not (String.is_valid_utf_8 data) then
        as_json "'utf-8' codec can't decode the file"
      else
        match Yojson.Safe.from_string data with
        | exception Yojson.Json_error m -> as_json m
        | v -> (
            match first_constant v with
            | Some name -> as_json (name ^ " is not JSON")
            | None -> (
                match dict v with
                | `Assoc _ as v -> Ok v
                | _ -> Error "settings.json is not an object")))

let os = function Ok v -> v | Error e -> raise (Os e)

let remove_stale (sys : Lh_sys.t) p =
  match sys.unlink p with
  | Ok () -> ()
  | Error e when Lh_os_error.is Unix.ENOENT e -> ()
  | Error e -> raise (Os e)

let gemini_home (c : config) reach =
  let sys = c.sys in
  let env = c.process_env in
  let user_home =
    match truthy (Env.find env "GEMINI_CLI_HOME") with
    | Some h -> h
    | None -> sys.home ()
  in
  let user_dir = path_join user_home ".gemini" in
  match read_settings c (path_join user_dir "settings.json") with
  | exception Os e -> Error (Lh_os_error.to_string e)
  | Error m -> Error ("the user's " ^ m)
  | Ok user -> (
      let home = path_join (Abs_path.to_string c.conf_dir) "gemini-home" in
      let target = path_join home ".gemini" in
      try
        os (mkdir_p sys target 0o700 ~parents:true ~exist_ok:true);
        let wanted =
          if os (pl_is_dir sys user_dir) then
            List.filter_map
              (fun name ->
                if List.mem name private_names || List.mem name redirected then
                  None
                else Some (name, path_join user_dir name))
              (os (sys.readdir user_dir))
          else []
        in
        let wanted =
          List.fold_left
            (fun wanted name ->
              let entry = path_join target name in
              if List.mem name redirected then (
                remove_stale sys entry;
                wanted)
              else if List.mem name private_names then wanted
              else if os (pl_is_symlink sys entry) then (
                match List.assoc_opt name wanted with
                | Some source
                  when Launch_fs.pathlib_str (os (sys.readlink entry)) = source
                  ->
                    List.remove_assoc name wanted
                | Some _ | None ->
                    remove_stale sys entry;
                    wanted)
              else wanted)
            wanted
            (os (sys.readdir target))
        in
        List.iter
          (fun (name, source) ->
            let link = path_join target name in
            if os (pl_is_symlink sys link) then remove_stale sys link;
            if not (os (pl_exists sys link)) then
              match sys.symlink ~target:source link with
              | Ok () -> ()
              | Error e when Lh_os_error.is Unix.EEXIST e -> ()
              | Error e -> raise (Os e))
          wanted;
        match settings c user reach with
        | Error m -> Error m
        | Ok s ->
            let payload = dumps s in
            let temporary =
              os
                (mkstemp_write sys ~dir:target ~prefix:".settings."
                   ~suffix:".tmp" ~perm:0o600 payload)
            in
            (match sys.rename temporary (path_join target "settings.json") with
            | Ok () -> ()
            | Error e ->
                (try remove_stale sys temporary with Os _ -> ());
                raise (Os e));
            Ok home
      with Os e -> Error (Lh_os_error.to_string e))

let trusted_folders (c : config) =
  let env = c.process_env in
  match truthy (Env.find env "GEMINI_CLI_TRUSTED_FOLDERS_PATH") with
  | Some named -> Launch_fs.pathlib_str named
  | None ->
      let home =
        match truthy (Env.find env "GEMINI_CLI_HOME") with
        | Some h -> h
        | None -> c.sys.home ()
      in
      path_join home ".gemini/trustedFolders.json"

let gemini_command (c : config) command =
  match gemini_home c (mesh_reach_env c) with
  | Error m ->
      Error (Lh_error.Gemini_settings_refused ("Gemini settings: " ^ m))
  | Ok home ->
      Ok
        (Shell_line.unsafe_of_string
           (Printf.sprintf
              "env GEMINI_CLI_HOME=%s GEMINI_CLI_TRUSTED_FOLDERS_PATH=%s %s"
              (Launch_shlex.quote home)
              (Launch_shlex.quote (trusted_folders c))
              command))
