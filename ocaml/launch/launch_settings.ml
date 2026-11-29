(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Preset = Launch_agent.Preset
module J = Launch_json

(* Errors *)

type root_error =
  | Root_invalid
  | Root_not_absolute
  | Root_unavailable
  | Root_outside_home

type invalid =
  | Not_exactly_v1
  | Roots_and_agents_required
  | Root of root_error
  | Roots_not_unique
  | Agents_not_unique
  | Agent_not_integrated
  | Env_invalid
  | Env_not_physical
  | Env_unavailable
  | Env_too_large
  | Env_not_json
  | Folder_count
  | No_agent_enabled
  | Unknown_agent of string
  | Root_refused of string * root_error
  | Root_protected of string
  | Settings_too_large
  | Runner_too_large of string
  | Runner_not_json of string
  | Runner_not_object of string
  | Runner_would_exceed
  | Folders_expected
  | Options_not_v1
  | Options_not_a_map
  | Options_unknown_preset of string
  | Options_invalid_tokens of string
  | Options_unavailable
  | Options_too_large
  | Options_not_json
  | Options_would_be_too_large

type conflict = Not_configured | Stale_revision | Stale_options | File_changed

type error =
  | Invalid of invalid
  | Other_runner_version of string
  | Conflict of conflict
  | Os_error of string

let env_name = "MESH_LAUNCH_SETTINGS"
let max_bytes = 16 * 1024
let max_roots = 16
let max_path = 1024
let runner_settings_file = "settings.json"
let agent_options_file = "agent-launch-options.json"
let options_max_bytes = 16 * 1024
let options_max_tokens = 32
let options_max_token = 512
let recent_max = 8

(* Unicode, as Python 3.14 (Unicode 16.0) sees it *)

let decode_utf8 s =
  let n = String.length s in
  let rec go i acc =
    if i >= n then Some (List.rev acc)
    else
      let d = String.get_utf_8_uchar s i in
      if Uchar.utf_decode_is_valid d then
        go (i + Uchar.utf_decode_length d) (Uchar.utf_decode_uchar d :: acc)
      else None
  in
  go 0 []

let code_points s =
  match decode_utf8 s with Some l -> l | None -> invalid_arg "not UTF-8"

let length s = List.length (code_points s)

let prefix n s =
  let b = Buffer.create (String.length s) in
  List.iteri
    (fun i u -> if i < n then Buffer.add_utf_8_uchar b u)
    (code_points s);
  Buffer.contents b

let category u : Uucp.Gc.t =
  match Uucp.Age.age u with
  | `Version (major, minor) when major > 16 || (major = 16 && minor > 0) -> `Cn
  | `Unassigned -> `Cn
  | `Version _ -> Uucp.Gc.general_category u

let hidden u =
  match category u with
  | `Cc | `Cf | `Cs | `Co | `Cn | `Zl | `Zp -> true
  | `Ll | `Lm | `Lo | `Lt | `Lu | `Mc | `Me | `Mn | `Nd | `Nl | `No | `Pc | `Pd
  | `Pe | `Pf | `Pi | `Po | `Ps | `Sc | `Sk | `Sm | `So | `Zs ->
      false

let printable u =
  Uchar.to_int u = 0x20
  ||
  match category u with
  | `Cc | `Cf | `Cs | `Co | `Cn | `Zl | `Zp | `Zs -> false
  | `Ll | `Lm | `Lo | `Lt | `Lu | `Mc | `Me | `Mn | `Nd | `Nl | `No | `Pc | `Pd
  | `Pe | `Pf | `Pi | `Po | `Ps | `Sc | `Sk | `Sm | `So ->
      true

let python_repr s =
  let quote =
    if String.contains s '\'' && not (String.contains s '"') then '"' else '\''
  in
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b quote;
  List.iter
    (fun u ->
      let c = Uchar.to_int u in
      if c = Char.code quote || c = 0x5C then (
        Buffer.add_char b '\\';
        Buffer.add_char b (Char.chr c))
      else if c = 0x09 then Buffer.add_string b "\\t"
      else if c = 0x0A then Buffer.add_string b "\\n"
      else if c = 0x0D then Buffer.add_string b "\\r"
      else if c < 0x20 || c = 0x7F then
        Buffer.add_string b (Printf.sprintf "\\x%02x" c)
      else if c < 0x7F || printable u then Buffer.add_utf_8_uchar b u
      else if c <= 0xFF then Buffer.add_string b (Printf.sprintf "\\x%02x" c)
      else if c <= 0xFFFF then Buffer.add_string b (Printf.sprintf "\\u%04x" c)
      else Buffer.add_string b (Printf.sprintf "\\U%08x" c))
    (code_points s);
  Buffer.add_char b quote;
  Buffer.contents b

let rec python_repr_value = function
  | J.String s -> python_repr s
  | v -> python_str v

and python_str = function
  | J.Null -> "None"
  | J.Bool true -> "True"
  | J.Bool false -> "False"
  | J.Int i -> string_of_int i
  | J.Float f -> J.float_repr f
  | J.String s -> s
  | J.List items ->
      "[" ^ String.concat ", " (List.map python_repr_value items) ^ "]"
  | J.Object fields ->
      "{"
      ^ String.concat ", "
          (List.map
             (fun (k, v) -> python_repr k ^ ": " ^ python_repr_value v)
             fields)
      ^ "}"

(* Messages *)

let root_message = function
  | Root_invalid -> "workspace root is invalid"
  | Root_not_absolute -> "workspace root must be absolute"
  | Root_unavailable -> "workspace root is unavailable"
  | Root_outside_home -> "workspace root is outside the Mesh home perimeter"

let invalid_message = function
  | Not_exactly_v1 -> "launch settings must be exactly v1"
  | Roots_and_agents_required ->
      "workspace roots and enabled agents are required"
  | Root e -> root_message e
  | Roots_not_unique -> "workspace roots must be unique"
  | Agents_not_unique -> "enabled agents must be unique identifiers"
  | Agent_not_integrated -> "enabled agent is not integrated"
  | Env_invalid -> env_name ^ " is invalid"
  | Env_not_physical -> env_name ^ " must name a physical absolute file"
  | Env_unavailable -> env_name ^ " is unavailable"
  | Env_too_large -> env_name ^ " is too large"
  | Env_not_json -> env_name ^ " is not JSON"
  | Folder_count ->
      Printf.sprintf "between 1 and %d workspace folders are required" max_roots
  | No_agent_enabled -> "at least one agent must stay enabled"
  | Unknown_agent shown -> "unknown agent: " ^ shown
  | Root_refused (shown, e) -> shown ^ ": " ^ root_message e
  | Root_protected shown ->
      shown
      ^ ": this folder holds credentials or Mesh's own configuration and \
         cannot be a work folder"
  | Settings_too_large -> "settings are too large"
  | Runner_too_large name ->
      Printf.sprintf "%s: larger than %d bytes" name max_bytes
  | Runner_not_json name -> name ^ ": not valid JSON"
  | Runner_not_object name -> name ^ ": not a JSON object"
  | Runner_would_exceed ->
      Printf.sprintf "%s: the settings would exceed %d bytes"
        runner_settings_file max_bytes
  | Folders_expected -> "recent_folders: a list of folders is expected"
  | Options_not_v1 -> agent_options_file ^ " must be exactly v1"
  | Options_not_a_map ->
      agent_options_file ^ ": options must map known presets to tokens"
  | Options_unknown_preset kind ->
      Printf.sprintf "%s: %s is not a known agent preset" agent_options_file
        (python_repr kind)
  | Options_invalid_tokens kind ->
      Printf.sprintf "%s: %s has an invalid token list" agent_options_file
        (python_repr kind)
  | Options_unavailable -> agent_options_file ^ " is unavailable"
  | Options_too_large -> agent_options_file ^ " is too large"
  | Options_not_json -> agent_options_file ^ " is not JSON"
  | Options_would_be_too_large ->
      agent_options_file ^ ": the options would be too large"

let conflict_code = function
  | Not_configured -> "not-configured"
  | Stale_revision | Stale_options -> "stale-revision"
  | File_changed -> "file-changed"

let message = function
  | Invalid i -> invalid_message i
  | Other_runner_version name -> name ^ ": written by another version of Mesh"
  | Conflict Not_configured ->
      env_name ^ " is not set: there is no settings file to edit"
  | Conflict Stale_revision -> "the settings changed since this page loaded"
  | Conflict Stale_options ->
      "the launch options changed since this page loaded"
  | Conflict File_changed ->
      "the settings file was edited outside Mesh; restart the server to apply \
       it"
  | Os_error text -> text

let ( let* ) = Result.bind
let invalid i = Error (Invalid i)

(* Paths *)

let components s =
  List.filter (fun p -> p <> "" && p <> ".") (String.split_on_char '/' s)

let pathlib s =
  let root =
    if
      String.starts_with ~prefix:"//" s
      && not (String.starts_with ~prefix:"///" s)
    then "//"
    else if String.starts_with ~prefix:"/" s then "/"
    else ""
  in
  match (root, components s) with
  | "", [] -> "."
  | root, parts -> root ^ String.concat "/" parts

let normpath s =
  if s = "" then "."
  else
    let slashes =
      if
        String.starts_with ~prefix:"//" s
        && not (String.starts_with ~prefix:"///" s)
      then "//"
      else if String.starts_with ~prefix:"/" s then "/"
      else ""
    in
    let parts =
      List.fold_left
        (fun acc p ->
          if p = "" || p = "." then acc
          else if p <> ".." then p :: acc
          else
            match acc with
            | last :: rest when last <> ".." -> rest
            | _ when slashes <> "" -> acc
            | _ -> p :: acc)
        []
        (String.split_on_char '/' s)
    in
    let body = slashes ^ String.concat "/" (List.rev parts) in
    if body = "" then "." else body

let abspath s =
  normpath
    (if String.starts_with ~prefix:"/" s then s
     else Filename.concat (Sys.getcwd ()) s)

let unix_message e arg =
  Printf.sprintf "[%s] %s: %s" (Unix.error_message e) arg arg

type item = Name of string | Resolved of string

let realpath ~strict filename =
  let seen = Hashtbl.create 8 in
  let exception Os of string in
  let rec loop rest part_count path =
    if part_count = 0 then path
    else
      match rest with
      | [] -> path
      | Resolved link :: rest ->
          Hashtbl.replace seen link (Some path);
          loop rest part_count path
      | Name name :: rest -> (
          let part_count = part_count - 1 in
          if name = "" || name = "." then loop rest part_count path
          else if name = ".." then
            let i = String.rindex path '/' in
            loop rest part_count (if i = 0 then "/" else String.sub path 0 i)
          else
            let newpath =
              if path = "/" then path ^ name else path ^ "/" ^ name
            in
            let step =
              try
                let st = Unix.lstat newpath in
                if st.Unix.st_kind <> Unix.S_LNK then (
                  if strict && part_count > 0 && st.Unix.st_kind <> Unix.S_DIR
                  then raise (Os (unix_message Unix.ENOTDIR newpath));
                  `Continue newpath)
                else
                  match Hashtbl.find_opt seen newpath with
                  | Some (Some cached) -> `Continue cached
                  | Some None ->
                      if strict then
                        raise (Os (unix_message Unix.ELOOP newpath));
                      `Continue newpath
                  | None -> `Link (Unix.readlink newpath)
              with Unix.Unix_error (e, _, _) ->
                if strict then raise (Os (unix_message e newpath))
                else `Continue newpath
            in
            match step with
            | `Continue p -> loop rest part_count p
            | `Link target ->
                let path =
                  if String.starts_with ~prefix:"/" target then "/" else path
                in
                Hashtbl.replace seen newpath None;
                let parts = String.split_on_char '/' target in
                loop
                  (List.map (fun p -> Name p) parts @ (Resolved newpath :: rest))
                  (part_count + List.length parts)
                  path)
  in
  try
    if String.contains filename '\000' then raise (Os "embedded null byte");
    let parts = String.split_on_char '/' filename in
    let start =
      if String.starts_with ~prefix:"/" filename then "/" else Sys.getcwd ()
    in
    Ok (loop (List.map (fun p -> Name p) parts) (List.length parts) start)
  with Os m -> Error m

(* Path.resolve(strict=...) of a pathlib path *)
let resolve ~strict s = realpath ~strict (pathlib s)

let inside path parent =
  path = parent
  || String.starts_with
       ~prefix:
         (if String.ends_with ~suffix:"/" parent then parent else parent ^ "/")
       path

let is_dir p =
  try (Unix.stat p).Unix.st_kind = Unix.S_DIR with Unix.Unix_error _ -> false

(* Settings *)

type root = string

let root_path r = r

type revision = string

let revision_of raw = Digestif.SHA256.(to_hex (digest_string raw))
let revision_hex r = r

type configured_settings = {
  roots : root list;
  agents : Preset.t list;
  source : string option;
}

type t = Unconfigured | Configured of configured_settings

let sorted_presets l =
  List.sort_uniq
    (fun a b -> String.compare (Preset.to_string a) (Preset.to_string b))
    l

let unconfigured = Unconfigured
let configured = function Unconfigured -> false | Configured _ -> true
let roots = function Unconfigured -> [] | Configured c -> c.roots

let enabled_agents = function
  | Unconfigured -> sorted_presets Preset.all
  | Configured c -> sorted_presets c.agents

let source = function Unconfigured -> None | Configured c -> c.source
let roots_of = roots

let resolved_home home =
  match resolve ~strict:true home with
  | Ok h -> Ok h
  | Error m -> Error (Os_error m)

let check_root value ~home =
  match value with
  | J.String s when s <> "" && length s <= max_path -> (
      let path = pathlib s in
      if not (String.starts_with ~prefix:"/" path) then Error Root_not_absolute
      else
        match realpath ~strict:true path with
        | Error _ -> Error Root_unavailable
        | Ok resolved when decode_utf8 resolved = None -> Error Root_unavailable
        | Ok resolved ->
            if (not (is_dir resolved)) || not (inside resolved home) then
              Error Root_outside_home
            else Ok resolved)
  | _ -> Error Root_invalid

let python_one = J.Int 1

let rec map_result f = function
  | [] -> Ok []
  | x :: rest ->
      let* y = f x in
      let* ys = map_result f rest in
      Ok (y :: ys)

let rec has_duplicate = function
  | [] -> false
  | x :: rest -> List.mem x rest || has_duplicate rest

let parse ~home value =
  let* home = resolved_home home in
  match value with
  | J.Object fields
    when List.sort compare (List.map fst fields)
         = [ "enabled_agents"; "v"; "workspace_roots" ]
         && J.python_equal (List.assoc "v" fields) python_one -> (
      match
        (List.assoc "workspace_roots" fields, List.assoc "enabled_agents" fields)
      with
      | J.List roots, J.List agents
        when List.length roots >= 1
             && List.length roots <= max_roots
             && agents <> [] ->
          let* resolved =
            map_result
              (fun r ->
                Result.map_error
                  (fun e -> Invalid (Root e))
                  (check_root r ~home))
              roots
          in
          if has_duplicate resolved then invalid Roots_not_unique
          else
            let names =
              List.filter_map
                (function J.String s -> Some s | _ -> None)
                agents
            in
            if List.length names <> List.length agents || has_duplicate names
            then invalid Agents_not_unique
            else
              let presets = List.map Preset.of_string names in
              if List.mem None presets then invalid Agent_not_integrated
              else
                Ok
                  (Configured
                     {
                       roots = resolved;
                       agents = List.filter_map Fun.id presets;
                       source = None;
                     })
      | _ -> invalid Roots_and_agents_required)
  | _ -> invalid Not_exactly_v1

let preset_names () = List.map Preset.to_string (sorted_presets Preset.all)

let defaults ~home =
  let* h = resolved_home home in
  Ok
    (J.Object
       [
         ( "enabled_agents",
           J.List (List.map (fun n -> J.String n) (preset_names ())) );
         ("workspace_roots", J.List [ J.String h ]);
       ])

let is_symlink p =
  try (Unix.lstat p).Unix.st_kind = Unix.S_LNK with Unix.Unix_error _ -> false

let file_from_env env =
  match env env_name with
  | None -> Ok None
  | Some "" -> invalid Env_invalid
  | Some selected ->
      let path = pathlib selected in
      if (not (String.starts_with ~prefix:"/" path)) || is_symlink path then
        invalid Env_not_physical
      else Ok (Some path)

(* Whole file, or None past [limit] bytes; Error on an OS error. *)
let read_file ?limit path =
  match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error (e, _, _) -> Error e
  | fd ->
      Fun.protect
        ~finally:(fun () -> Unix.close fd)
        (fun () ->
          let b = Buffer.create 4096 in
          let chunk = Bytes.create 65536 in
          let rec go () =
            match limit with
            | Some l when Buffer.length b > l -> Ok (Buffer.sub b 0 (l + 1))
            | _ -> (
                match Unix.read fd chunk 0 (Bytes.length chunk) with
                | 0 -> Ok (Buffer.contents b)
                | n ->
                    Buffer.add_subbytes b chunk 0 n;
                    go ()
                | exception Unix.Unix_error (Unix.EINTR, _, _) -> go ()
                | exception Unix.Unix_error (e, _, _) -> Error e)
          in
          go ())

let read_settings path =
  match read_file path with
  | Error _ -> invalid Env_unavailable
  | Ok raw ->
      if String.length raw > max_bytes then invalid Env_too_large else Ok raw

let load_with_revision ~env ~home =
  let* path = file_from_env env in
  match path with
  | None -> Ok (Unconfigured, None)
  | Some path -> (
      let* raw = read_settings path in
      match J.decode raw with
      | Error _ -> invalid Env_not_json
      | Ok value -> (
          let* settings = parse ~home value in
          match settings with
          | Configured c ->
              Ok
                ( Configured { c with source = Some path },
                  Some (revision_of raw) )
          | Unconfigured -> Ok (Unconfigured, Some (revision_of raw))))

let load_from_env ~env ~home = Result.map fst (load_with_revision ~env ~home)

let allows_cwd t cwd =
  match t with
  | Unconfigured -> true
  | Configured c -> (
      match resolve ~strict:true cwd with
      | Error _ -> false
      | Ok candidate -> List.exists (fun root -> inside candidate root) c.roots)

let doctor t =
  J.encode ~ensure_ascii:true J.Compact
    (J.Object
       [
         ("v", J.Int 1);
         ("configured", J.Bool (configured t));
         ("workspace_roots", J.List (List.map (fun r -> J.String r) (roots t)));
         ( "enabled_agents",
           J.List
             (List.map
                (fun p -> J.String (Preset.to_string p))
                (enabled_agents t)) );
       ])

(* Protected places *)

type places = (string * string) list

let deny_places deny =
  List.map
    (fun entry ->
      let entry = pathlib entry in
      let resolved =
        match resolve ~strict:false entry with Ok r -> r | Error _ -> entry
      in
      (abspath entry, resolved))
    deny

let protected root resolved places =
  let typed = abspath root in
  List.exists
    (fun (entry, entry_resolved) ->
      inside typed entry || inside resolved entry_resolved)
    places

(* Atomic replacement, as fsutil.atomic_write *)

let rec mkdir_p dir =
  if not (Sys.file_exists dir) then (
    mkdir_p (Filename.dirname dir);
    try Unix.mkdir dir 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

let atomic_write path text mode =
  let dir = Filename.dirname path and name = Filename.basename path in
  try
    mkdir_p dir;
    let rec create attempt =
      let tmp =
        Filename.concat dir
          (Printf.sprintf ".%s.%08x" name
             (Random.State.bits (Random.State.make_self_init ())))
      in
      match
        Unix.openfile tmp
          [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
          0o600
      with
      | fd -> (tmp, fd)
      | exception Unix.Unix_error (Unix.EEXIST, _, _) when attempt < 100 ->
          create (attempt + 1)
    in
    let tmp, fd = create 0 in
    try
      Fun.protect
        ~finally:(fun () -> Unix.close fd)
        (fun () ->
          let rec write off =
            if off < String.length text then
              write
                (off
                + Unix.write_substring fd text off (String.length text - off))
          in
          write 0;
          Unix.fsync fd);
      Unix.chmod tmp mode;
      Unix.rename tmp path;
      Ok ()
    with e ->
      (try Unix.unlink tmp with Unix.Unix_error _ -> ());
      raise e
  with Unix.Unix_error (e, fn, arg) ->
    Error (Os_error (Printf.sprintf "%s: %s %s" (Unix.error_message e) fn arg))

let file_mode path =
  try Some ((Unix.stat path).Unix.st_perm land 0o777)
  with Unix.Unix_error _ -> None

(* Owner edits *)

let validate_update ~home ~deny ~agents ~roots =
  let* home_resolved = resolved_home home in
  match roots with
  | J.List roots_list
    when List.length roots_list >= 1 && List.length roots_list <= max_roots -> (
      match agents with
      | J.List (_ :: _ as agent_list) ->
          let* () =
            List.fold_left
              (fun acc agent ->
                let* () = acc in
                match agent with
                | J.String s when Preset.of_string s <> None -> Ok ()
                | other ->
                    invalid (Unknown_agent (prefix 40 (python_str other))))
              (Ok ()) agent_list
          in
          let places = lazy (deny_places deny) in
          let* resolved =
            map_result
              (fun root ->
                let shown =
                  match root with J.String s -> prefix 80 s | _ -> "?"
                in
                match check_root root ~home:home_resolved with
                | Error e -> invalid (Root_refused (shown, e))
                | Ok path ->
                    let typed =
                      match root with J.String s -> s | _ -> assert false
                    in
                    if protected typed path (Lazy.force places) then
                      invalid (Root_protected shown)
                    else Ok path)
              roots_list
          in
          parse ~home
            (J.Object
               [
                 ("v", J.Int 1);
                 ( "workspace_roots",
                   J.List (List.map (fun r -> J.String r) resolved) );
                 ("enabled_agents", agents);
               ])
      | _ -> invalid No_agent_enabled)
  | _ -> invalid Folder_count

let write_update ~env ~home ~deny ~agents ~roots ~expected ~applied =
  let* path = file_from_env env in
  match path with
  | None -> Error (Conflict Not_configured)
  | Some path -> (
      match applied with
      | Some applied when expected = applied -> (
          let* raw = read_settings path in
          if revision_of raw <> applied then Error (Conflict File_changed)
          else
            let* settings = validate_update ~home ~deny ~agents ~roots in
            let text =
              J.encode ~ensure_ascii:true J.Indent2
                (J.Object
                   [
                     ("v", J.Int 1);
                     ( "workspace_roots",
                       J.List
                         (List.map (fun r -> J.String r) (roots_of settings)) );
                     ( "enabled_agents",
                       J.List
                         (List.map
                            (fun p -> J.String (Preset.to_string p))
                            (enabled_agents settings)) );
                   ])
              ^ "\n"
            in
            if String.length text > max_bytes then invalid Settings_too_large
            else
              match file_mode path with
              | None -> Error (Os_error ("cannot stat " ^ path))
              | Some mode -> (
                  let* () = atomic_write path text mode in
                  match settings with
                  | Configured c ->
                      Ok
                        ( Configured { c with source = Some path },
                          revision_of text )
                  | Unconfigured -> Ok (settings, revision_of text)))
      | _ -> Error (Conflict Stale_revision))

(* Runner settings: the recent folders *)

let plain_folder value =
  match decode_utf8 value with
  | None -> false
  | Some cps ->
      String.starts_with ~prefix:"/" value
      && (not (String.starts_with ~prefix:"//" value))
      && value = normpath value
      && String.length (J.encode ~ensure_ascii:false J.Compact (J.String value))
         <= max_path + 2
      && not (List.exists hidden cps)

let dedupe l =
  List.rev
    (List.fold_left
       (fun acc x -> if List.mem x acc then acc else x :: acc)
       [] l)

let rec take n = function
  | x :: rest when n > 0 -> x :: take (n - 1) rest
  | _ -> []

let runner_folders l = take recent_max (dedupe (List.filter plain_folder l))

let path_name path =
  let p = pathlib path in
  match String.rindex_opt p '/' with
  | Some i -> String.sub p (i + 1) (String.length p - i - 1)
  | None -> p

let stored_runner_settings path =
  let name = path_name path in
  match read_file ~limit:max_bytes path with
  | Error Unix.ENOENT -> Ok []
  | Error e -> Error (Os_error (unix_message e path))
  | Ok data -> (
      if String.length data > max_bytes then invalid (Runner_too_large name)
      else
        match J.decode data with
        | Error _ -> invalid (Runner_not_json name)
        | Ok (J.Object fields) -> (
            match List.assoc_opt "v" fields with
            | Some v when not (J.python_equal v python_one) ->
                Error (Other_runner_version name)
            | _ -> Ok fields)
        | Ok _ -> invalid (Runner_not_object name))

let replace_or_append key value fields =
  if List.mem_assoc key fields then
    List.map (fun (k, v) -> if k = key then (k, value) else (k, v)) fields
  else fields @ [ (key, value) ]

let add_recent_folders path folders ~newest =
  let path = pathlib path in
  let* stored = stored_runner_settings path in
  let kept =
    match List.assoc_opt "recent_folders" stored with
    | Some (J.List entries) ->
        runner_folders
          (List.filter_map
             (function J.String s -> Some s | _ -> None)
             entries)
    | _ -> []
  in
  let recent =
    runner_folders (if newest then folders @ kept else kept @ folders)
  in
  let merged =
    replace_or_append "recent_folders"
      (J.List (List.map (fun s -> J.String s) recent))
      (replace_or_append "v" (J.Int 1) stored)
  in
  let text = J.encode ~ensure_ascii:false J.Indent2 (J.Object merged) ^ "\n" in
  if String.length text > max_bytes then invalid Runner_would_exceed
  else
    let* () = atomic_write path text 0o600 in
    Ok recent

(* Agent launch options *)

type options = (Preset.t * string list) list

let valid_token = function
  | J.String s ->
      s <> ""
      && (not (String.contains s '\n'))
      && (not (String.contains s '\r'))
      && (not (String.contains s '\000'))
      && length s <= options_max_token
  | _ -> false

let parse_agent_options value =
  match value with
  | J.Object fields
    when List.sort compare (List.map fst fields) = [ "options"; "v" ]
         && J.python_equal (List.assoc "v" fields) python_one -> (
      match List.assoc "options" fields with
      | J.Object options when List.length options <= List.length Preset.all ->
          map_result
            (fun (kind, tokens) ->
              match Preset.of_string kind with
              | None -> invalid (Options_unknown_preset kind)
              | Some preset -> (
                  match tokens with
                  | J.List l
                    when List.length l >= 1
                         && List.length l <= options_max_tokens
                         && List.for_all valid_token l ->
                      Ok
                        ( preset,
                          List.map
                            (function J.String s -> s | _ -> assert false)
                            l )
                  | _ -> invalid (Options_invalid_tokens kind)))
            options
      | _ -> invalid Options_not_a_map)
  | _ -> invalid Options_not_v1

let load_agent_options path =
  let path = pathlib path in
  match read_file path with
  | Error Unix.ENOENT -> Ok ([], None)
  | Error _ -> invalid Options_unavailable
  | Ok raw -> (
      if String.length raw > options_max_bytes then invalid Options_too_large
      else
        match J.decode raw with
        | Error _ -> invalid Options_not_json
        | Ok value ->
            let* parsed = parse_agent_options value in
            Ok (parsed, Some (revision_of raw)))

let write_agent_options path ~changes ~expected =
  let path = pathlib path in
  let* stored, current = load_agent_options path in
  if expected <> current then Error (Conflict Stale_options)
  else
    let merged =
      List.fold_left
        (fun acc (kind, tokens) ->
          if List.mem_assoc kind acc then
            List.map
              (fun (k, v) -> if k = kind then (k, tokens) else (k, v))
              acc
          else acc @ [ (kind, tokens) ])
        stored changes
      |> List.filter (fun (_, tokens) -> tokens <> [])
    in
    let sorted =
      List.sort
        (fun (a, _) (b, _) ->
          String.compare (Preset.to_string a) (Preset.to_string b))
        merged
    in
    let text =
      J.encode ~ensure_ascii:true J.Indent2
        (J.Object
           [
             ("v", J.Int 1);
             ( "options",
               J.Object
                 (List.map
                    (fun (kind, tokens) ->
                      ( Preset.to_string kind,
                        J.List (List.map (fun s -> J.String s) tokens) ))
                    sorted) );
           ])
      ^ "\n"
    in
    if String.length text > options_max_bytes then
      invalid Options_would_be_too_large
    else
      let mode = match file_mode path with Some m -> m | None -> 0o600 in
      let* () = atomic_write path text mode in
      Ok (merged, revision_of text)
