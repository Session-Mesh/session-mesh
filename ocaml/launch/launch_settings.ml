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
  | Runner_text of string
  | Unknown_runner_setting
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
  | Symlink_loop of string
  | Symlinks_too_deep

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
let operator_name_max = 40
let runner_max_marks = 3

(* Unicode, as Python 3.12 (Unicode 15.0.0) sees it *)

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

(* A code point Uucp dates after 15.0 is unassigned for Python 3.12 (15.1
   included). U+1171E is the one code point assigned in 15.0 whose category
   changed since (Mn, Mc from 16.0). *)
let category u : Uucp.Gc.t =
  match Uucp.Age.age u with
  | `Version (major, minor) when major > 15 || (major = 15 && minor > 0) -> `Cn
  | `Unassigned -> `Cn
  | `Version _ when Uchar.to_int u = 0x1171E -> `Mn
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
  (* A byte that is not UTF-8 is the lone surrogate U+DCxx Python's
     surrogateescape decodes a file name to; it is never printable. *)
  let n = String.length s in
  let rec items i acc =
    if i >= n then List.rev acc
    else
      let d = String.get_utf_8_uchar s i in
      if Uchar.utf_decode_is_valid d then
        items
          (i + Uchar.utf_decode_length d)
          (`U (Uchar.utf_decode_uchar d) :: acc)
      else items (i + 1) (`Byte (Char.code s.[i]) :: acc)
  in
  List.iter
    (function
      | `Byte c -> Buffer.add_string b (Printf.sprintf "\\udc%02x" c)
      | `U u ->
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
          else if c <= 0xFF then
            Buffer.add_string b (Printf.sprintf "\\x%02x" c)
          else if c <= 0xFFFF then
            Buffer.add_string b (Printf.sprintf "\\u%04x" c)
          else Buffer.add_string b (Printf.sprintf "\\U%08x" c))
    (items 0 []);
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
  | Runner_text key ->
      Printf.sprintf
        "%s: at most %d characters, no control, bidi or invisible character, \
         at most %d combining marks in a row"
        key operator_name_max runner_max_marks
  | Unknown_runner_setting -> "unknown runner setting"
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
  | Symlink_loop path -> "Symlink loop from " ^ python_repr path
  | Symlinks_too_deep -> "maximum recursion depth exceeded"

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

(* posixpath.join of two paths, and posixpath.split *)
let join a b =
  if String.starts_with ~prefix:"/" b then b
  else if a = "" || String.ends_with ~suffix:"/" a then a ^ b
  else a ^ "/" ^ b

let split p =
  let i = match String.rindex_opt p '/' with Some i -> i + 1 | None -> 0 in
  let head = String.sub p 0 i and tail = String.sub p i (String.length p - i) in
  let all_slashes = String.for_all (fun c -> c = '/') head in
  let head =
    if head <> "" && not all_slashes then (
      let j = ref (String.length head) in
      while !j > 0 && head.[!j - 1] = '/' do
        decr j
      done;
      String.sub head 0 !j)
    else head
  in
  (head, tail)

(* An OSError of posixpath.realpath: its errno and file name. *)
exception Os of Unix.error * string

(* os.lstat and the others raise ValueError on a NUL byte. *)
exception Nul

(* _joinrealpath recurses once per nested symbolic link, and Python 3.12
   raises RecursionError (a RuntimeError) a little under 1000 levels; the
   exact depth depends on the caller's stack, so this refuses from 900. *)
exception Too_deep

let max_link_depth = 900

(* posixpath._joinrealpath of Python 3.12, recursion and all: (path, ok),
   where [ok = false] when a loop was met (not strict) and the rest of the
   path is appended unresolved. *)
let rec join_real ?(depth = 0) ~strict seen path rest =
  let path, rest =
    if String.starts_with ~prefix:"/" rest then
      ("/", String.sub rest 1 (String.length rest - 1))
    else (path, rest)
  in
  let rec go path rest =
    if rest = "" then (path, true)
    else
      let name, rest =
        match String.index_opt rest '/' with
        | Some i ->
            ( String.sub rest 0 i,
              String.sub rest (i + 1) (String.length rest - i - 1) )
        | None -> (rest, "")
      in
      if name = "" || name = "." then go path rest
      else if name = ".." then
        let path =
          if path = "" then ".."
          else
            let head, tail = split path in
            if tail = ".." then join (join head "..") ".." else head
        in
        go path rest
      else
        let newpath = join path name in
        if String.contains newpath '\000' then raise Nul;
        let is_link =
          match Unix.lstat newpath with
          | st -> st.Unix.st_kind = Unix.S_LNK
          | exception Unix.Unix_error (e, _, _) ->
              if strict then raise (Os (e, newpath)) else false
        in
        if not is_link then go newpath rest
        else
          match Hashtbl.find_opt seen newpath with
          | Some (Some cached) -> go cached rest
          | Some None ->
              if strict then
                (* os.stat(newpath): ELOOP *)
                match Unix.stat newpath with
                | _ -> raise (Os (Unix.ELOOP, newpath))
                | exception Unix.Unix_error (e, _, _) -> raise (Os (e, newpath))
              else (join newpath rest, false)
          | None ->
              Hashtbl.replace seen newpath None;
              let target =
                try Unix.readlink newpath
                with Unix.Unix_error (e, _, _) -> raise (Os (e, newpath))
              in
              if depth >= max_link_depth then raise Too_deep;
              let resolved, ok =
                join_real ~depth:(depth + 1) ~strict seen path target
              in
              if not ok then (join resolved rest, false)
              else (
                Hashtbl.replace seen newpath (Some resolved);
                go resolved rest)
  in
  go path rest

let realpath_os ~strict filename =
  if String.contains filename '\000' then raise Nul;
  let path, _ = join_real ~strict (Hashtbl.create 8) "" filename in
  abspath path

let realpath ~strict filename =
  match realpath_os ~strict filename with
  | p -> Ok p
  | exception Os (e, name) -> Error (unix_message e name)
  | exception Nul -> Error "embedded null byte"
  | exception Too_deep -> Error "maximum recursion depth exceeded"

(* posixpath.realpath of Python 3.13 and later, iterative. It differs from
   3.12's in two ways: strict, a component that is not a directory and is
   followed by any part (even [..], an empty part or [.], also from a symbolic
   link's target) is ENOTDIR; not strict, a loop leaves the path at the link
   and the parts after it are still resolved ([loop/../alias] is [a]). *)
let realpath13 ~strict filename =
  if String.contains filename '\000' then raise Nul;
  let parts l = List.map (fun p -> `Part p) (String.split_on_char '/' l) in
  let rest = ref (parts filename) in
  let count = ref (List.length !rest) in
  let path =
    ref (if String.starts_with ~prefix:"/" filename then "/" else Sys.getcwd ())
  in
  let seen = Hashtbl.create 8 in
  while !count > 0 do
    match !rest with
    | [] -> count := 0
    | `Resolved link :: tl ->
        rest := tl;
        Hashtbl.replace seen link (Some !path)
    | `Part name :: tl -> (
        rest := tl;
        decr count;
        if name = "" || name = "." then ()
        else if name = ".." then
          path :=
            match String.rindex_opt !path '/' with
            | None | Some 0 -> "/"
            | Some i -> String.sub !path 0 i
        else
          let newpath =
            if !path = "/" then "/" ^ name else !path ^ "/" ^ name
          in
          match Unix.lstat newpath with
          | exception Unix.Unix_error (e, _, _) ->
              if strict then raise (Os (e, newpath)) else path := newpath
          | st when st.Unix.st_kind <> Unix.S_LNK ->
              if strict && !count > 0 && st.Unix.st_kind <> Unix.S_DIR then
                raise (Os (Unix.ENOTDIR, newpath));
              path := newpath
          | _ -> (
              match Hashtbl.find_opt seen newpath with
              | Some (Some cached) -> path := cached
              | Some None ->
                  if strict then raise (Os (Unix.ELOOP, newpath))
                  else path := newpath
              | None -> (
                  match Unix.readlink newpath with
                  | exception Unix.Unix_error (e, _, _) ->
                      if strict then raise (Os (e, newpath))
                      else path := newpath
                  | target ->
                      if String.starts_with ~prefix:"/" target then path := "/";
                      Hashtbl.replace seen newpath None;
                      let target = parts target in
                      rest := target @ (`Resolved newpath :: !rest);
                      count := !count + List.length target)))
  done;
  !path

(* [Runtime]: a RuntimeError, which launchsettings.py never catches. *)
type resolve_error = Resolve_os of string | Resolve_nul | Runtime of error

(* Path(s).resolve(strict=...) of Python 3.12: a loop is a RuntimeError, also
   when not strict (the stat of the result). *)
let resolve312 ~strict s =
  match realpath_os ~strict (pathlib s) with
  | exception Os (Unix.ELOOP, name) -> Error (Runtime (Symlink_loop name))
  | exception Too_deep -> Error (Runtime Symlinks_too_deep)
  | exception Os (e, name) -> Error (Resolve_os (unix_message e name))
  | exception Nul -> Error Resolve_nul
  | p -> (
      let p = pathlib p in
      if strict then Ok p
      else
        match Unix.stat p with
        | exception Unix.Unix_error (Unix.ELOOP, _, _) ->
            Error (Runtime (Symlink_loop p))
        | _ | (exception Unix.Unix_error _) -> Ok p)

(* Path(s).resolve(strict=...) of Python 3.13 and later (no RuntimeError). *)
let resolve13 ~strict s =
  match realpath13 ~strict (pathlib s) with
  | p -> Ok (pathlib p)
  | exception Os (e, name) -> Error (Resolve_os (unix_message e name))
  | exception Nul -> Error Resolve_nul

(* Strict: where 3.12 and 3.13+ differ, the stricter outcome. 3.12 first, so
   that its errors (a loop is a RuntimeError) stay as they are; then a path
   3.13+ refuses (a non-directory followed by [..]) is refused too, and one
   both resolve differently, which no case is known to give, is refused. *)
let resolve s =
  match resolve312 ~strict:true s with
  | Error _ as e -> e
  | Ok p -> (
      match resolve13 ~strict:true s with
      | Error _ as e -> e
      | Ok p' when p' = p -> Ok p
      | Ok p' ->
          Error
            (Resolve_os
               (Printf.sprintf "%s resolves to %s or %s by Python version"
                  (python_repr s) (python_repr p) (python_repr p'))))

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
  agents : string list;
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

let preset_names () = List.map Preset.to_string (sorted_presets Preset.all)

let enabled_catalogue ~presets = function
  | Unconfigured -> List.sort_uniq String.compare presets
  | Configured c -> List.sort_uniq String.compare c.agents

let enabled_agents settings = enabled_catalogue ~presets:(preset_names ()) settings
  |> List.filter_map Preset.of_string

let source = function Unconfigured -> None | Configured c -> c.source
let roots_of = roots

let resolved_home home =
  match resolve home with
  | Ok h -> Ok h
  | Error (Runtime e) -> Error e
  | Error (Resolve_os m) -> Error (Os_error m)
  | Error Resolve_nul -> Error (Os_error "embedded null byte")

(* _root: a loop is not one of its refusals (Python 3.12 lets the
   RuntimeError through). *)
let check_root value ~home =
  match value with
  | J.String s when s <> "" && length s <= max_path -> (
      let path = pathlib s in
      if not (String.starts_with ~prefix:"/" path) then
        Error (`Root Root_not_absolute)
      else
        match resolve path with
        | Error (Runtime e) -> Error (`Runtime e)
        | Error (Resolve_os _ | Resolve_nul) -> Error (`Root Root_unavailable)
        | Ok resolved when decode_utf8 resolved = None ->
            Error (`Root Root_unavailable)
        | Ok resolved ->
            if (not (is_dir resolved)) || not (inside resolved home) then
              Error (`Root Root_outside_home)
            else Ok resolved)
  | _ -> Error (`Root Root_invalid)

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

let parse_catalogue ~presets ~home value =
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
                  (function `Root e -> Invalid (Root e) | `Runtime e -> e)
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
              if List.exists (fun name -> not (List.mem name presets)) names then invalid Agent_not_integrated
              else
                Ok
                  (Configured
                     {
                       roots = resolved;
                       agents = names;
                       source = None;
                     })
      | _ -> invalid Roots_and_agents_required)
  | _ -> invalid Not_exactly_v1

let parse ~home value = parse_catalogue ~presets:(preset_names ()) ~home value

let defaults_catalogue ~presets ~home =
  let* h = resolved_home home in
  Ok
    (J.Object
       [
         ( "enabled_agents",
           J.List (List.map (fun n -> J.String n) (List.sort_uniq String.compare presets)) );
         ("workspace_roots", J.List [ J.String h ]);
       ])

let defaults ~home = defaults_catalogue ~presets:(preset_names ()) ~home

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

let load_catalogue_with_revision ~presets ~env ~home =
  let* path = file_from_env env in
  match path with
  | None -> Ok (Unconfigured, None)
  | Some path -> (
      let* raw = read_settings path in
      match J.decode raw with
      | Error _ -> invalid Env_not_json
      | Ok value -> (
          let* settings = parse_catalogue ~presets ~home value in
          match settings with
          | Configured c ->
              Ok
                ( Configured { c with source = Some path },
                  Some (revision_of raw) )
          | Unconfigured -> Ok (Unconfigured, Some (revision_of raw))))

let load_with_revision ~env ~home = load_catalogue_with_revision ~presets:(preset_names ()) ~env ~home

let load_from_env ~env ~home = Result.map fst (load_with_revision ~env ~home)

let allows_cwd t cwd =
  match t with
  | Unconfigured -> Ok true
  | Configured c -> (
      match resolve cwd with
      | Error (Runtime e) -> Error e
      | Error (Resolve_os _ | Resolve_nul) -> Ok false
      | Ok candidate ->
          Ok (List.exists (fun root -> inside candidate root) c.roots))

let doctor_catalogue ~presets t =
  J.encode ~ensure_ascii:true J.Compact
    (J.Object
       [
         ("v", J.Int 1);
         ("configured", J.Bool (configured t));
         ("workspace_roots", J.List (List.map (fun r -> J.String r) (roots t)));
         ( "enabled_agents",
           J.List
             (List.map
                (fun p -> J.String p)
                (enabled_catalogue ~presets t)) );
       ])

let doctor t = doctor_catalogue ~presets:(preset_names ()) t

(* Protected places *)

type places = (string * string) list

(* Each entry resolved as Python 3.12 does (its loop errors kept), and also as
   3.13+ does when that differs ([loop/../alias]: [alias] for 3.12, [a] for
   3.13+): both are protected. *)
let deny_places deny =
  let os_error = function
    | Runtime e -> e
    | Resolve_os m -> Os_error m
    | Resolve_nul -> Os_error "embedded null byte"
  in
  let* places =
    map_result
      (fun entry ->
        let entry = pathlib entry in
        let* resolved =
          Result.map_error os_error (resolve312 ~strict:false entry)
        in
        let* later =
          Result.map_error os_error (resolve13 ~strict:false entry)
        in
        let typed = abspath entry in
        Ok
          (if later = resolved then [ (typed, resolved) ]
           else [ (typed, resolved); (typed, later) ]))
      deny
  in
  Ok (List.concat places)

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

let validate_catalogue_update ~presets ~home ~deny ~agents ~roots =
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
                | J.String s when List.mem s presets -> Ok ()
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
                | Error (`Root e) -> invalid (Root_refused (shown, e))
                | Error (`Runtime e) -> Error e
                | Ok path ->
                    let typed =
                      match root with J.String s -> s | _ -> assert false
                    in
                    (* worked out after the root resolved, as Python's
                       _protected: a looping entry fails there *)
                    let* places = Lazy.force places in
                    if protected typed path places then
                      invalid (Root_protected shown)
                    else Ok path)
              roots_list
          in
          parse_catalogue ~presets ~home
            (J.Object
               [
                 ("v", J.Int 1);
                 ( "workspace_roots",
                   J.List (List.map (fun r -> J.String r) resolved) );
                 ("enabled_agents", agents);
               ])
      | _ -> invalid No_agent_enabled)
  | _ -> invalid Folder_count

let validate_update ~home ~deny ~agents ~roots =
  validate_catalogue_update ~presets:(preset_names ()) ~home ~deny ~agents ~roots

let write_catalogue_update ~presets ~env ~home ~deny ~agents ~roots ~expected ~applied =
  let* path = file_from_env env in
  match path with
  | None -> Error (Conflict Not_configured)
  | Some path -> (
      match applied with
      | Some applied when expected = applied -> (
          let* raw = read_settings path in
          if revision_of raw <> applied then Error (Conflict File_changed)
          else
            let* settings = validate_catalogue_update ~presets ~home ~deny ~agents ~roots in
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
                            (fun p -> J.String p)
                            (enabled_catalogue ~presets settings)) );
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

let write_update ~env ~home ~deny ~agents ~roots ~expected ~applied =
  write_catalogue_update ~presets:(preset_names ()) ~env ~home ~deny ~agents ~roots ~expected ~applied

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

let stored_runner_settings ?(any_version = false) path =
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
            | Some v when (not any_version) && not (J.python_equal v python_one)
              ->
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

(* Runner settings: the operator's name, and every setting read back *)

(* invisible or blank-looking characters of other categories
   (_INVISIBLE_MARKS) *)
let invisible_mark cp =
  List.mem cp
    [
      0x034F;
      0x115F;
      0x1160;
      0x180B;
      0x180C;
      0x180D;
      0x180F;
      0x2800;
      0x3164;
      0xFFA0;
      0xFFFC;
    ]
  || (cp >= 0xFE00 && cp < 0xFE10)
  || (cp >= 0xE0100 && cp < 0xE01F0)

let is_mark u =
  match category u with
  | `Mn | `Me -> true
  | `Cc | `Cf | `Cs | `Co | `Cn | `Zl | `Zp | `Ll | `Lm | `Lo | `Lt | `Lu | `Mc
  | `Nd | `Nl | `No | `Pc | `Pd | `Pe | `Pf | `Pi | `Po | `Ps | `Sc | `Sk | `Sm
  | `So | `Zs ->
      false

(* _mark_run_too_long *)
let mark_run_too_long cps =
  let rec go run = function
    | [] -> false
    | u :: rest ->
        let run = if is_mark u then run + 1 else 0 in
        run > runner_max_marks || go run rest
  in
  go 0 cps

let nfc_python s =
  (* uunf may be of a later Unicode version than Python 3.12's 15.0: a
     character assigned since is refused below as unassigned either way *)
  Uunf_string.normalize_utf_8 `NFC s

(* _runner_text *)
let runner_text key = function
  | J.String s -> (
      let text = Mesh_python_text.unicode_strip (nfc_python s) in
      match decode_utf8 text with
      | Some cps
        when List.length cps <= operator_name_max
             && (not (mark_run_too_long cps))
             && not
                  (List.exists
                     (fun u -> hidden u || invisible_mark (Uchar.to_int u))
                     cps) ->
          Ok (J.String text)
      | Some _ | None -> invalid (Runner_text key))
  | _ -> invalid (Runner_text key)

(* _runner_values: each setting's stored value when valid, else its default,
   in the order of the defaults *)
let runner_values stored =
  let operator_name =
    match List.assoc_opt "operator_name" stored with
    | Some v -> (
        match runner_text "operator_name" v with
        | Ok t -> t
        | Error _ -> J.String "")
    | None -> J.String ""
  in
  let recent_folders =
    match List.assoc_opt "recent_folders" stored with
    | Some (J.List entries) ->
        runner_folders
          (List.filter_map
             (function J.String s -> Some s | _ -> None)
             entries)
    | Some _ | None -> []
  in
  [
    ("operator_name", operator_name);
    ("recent_folders", J.List (List.map (fun s -> J.String s) recent_folders));
  ]

let read_runner_settings path =
  let stored =
    match stored_runner_settings ~any_version:true (pathlib path) with
    | Ok stored -> stored
    | Error _ -> []
  in
  J.Object (runner_values stored)

let write_runner_settings path changes =
  let path = pathlib path in
  match changes with
  | J.Object (_ :: _ as fields)
    when List.for_all (fun (k, _) -> k = "operator_name") fields ->
      let rec check acc = function
        | [] -> Ok (List.rev acc)
        | (k, v) :: rest -> (
            match runner_text k v with
            | Ok t -> check (replace_or_append k t acc) rest
            | Error e -> Error e)
      in
      let* changed = check [] fields in
      let* stored =
        match stored_runner_settings path with
        | Error (Other_runner_version _ as e) -> Error e
        | Error _ -> Ok []
        | Ok stored -> Ok stored
      in
      let merged =
        List.fold_left
          (fun acc (k, v) -> replace_or_append k v acc)
          (replace_or_append "v" (J.Int 1) stored)
          changed
      in
      let text =
        J.encode ~ensure_ascii:false J.Indent2 (J.Object merged) ^ "\n"
      in
      if String.length text > max_bytes then invalid Runner_would_exceed
      else
        let* () = atomic_write path text 0o600 in
        Ok
          (J.Object
             (runner_values
                (List.fold_left
                   (fun acc (k, v) -> replace_or_append k v acc)
                   stored changed)))
  | _ -> invalid Unknown_runner_setting

(* Agent launch options *)

type options = (Preset.t * string list) list
type named_options = (string * string list) list

let valid_token = function
  | J.String s ->
      s <> ""
      && (not (String.contains s '\n'))
      && (not (String.contains s '\r'))
      && (not (String.contains s '\000'))
      && length s <= options_max_token
  | _ -> false

let parse_catalogue_options ~presets value =
  match value with
  | J.Object fields
    when List.sort compare (List.map fst fields) = [ "options"; "v" ]
         && J.python_equal (List.assoc "v" fields) python_one -> (
      match List.assoc "options" fields with
      | J.Object options when List.length options <= List.length presets ->
          map_result
            (fun (kind, tokens) ->
              if not (List.mem kind presets) then invalid (Options_unknown_preset kind)
              else (
                  match tokens with
                  | J.List l
                    when List.length l >= 1
                         && List.length l <= options_max_tokens
                         && List.for_all valid_token l ->
                      Ok
                        ( kind,
                          List.map
                            (function J.String s -> s | _ -> assert false)
                            l )
                  | _ -> invalid (Options_invalid_tokens kind)))
            options
      | _ -> invalid Options_not_a_map)
  | _ -> invalid Options_not_v1

let legacy_options options = List.map (fun (name, tokens) ->
  match Preset.of_string name with
  | Some preset -> preset, tokens
  | None -> invalid_arg "Launch_settings: unknown legacy option") options

let parse_agent_options value = Result.map legacy_options (parse_catalogue_options ~presets:(preset_names ()) value)

let load_catalogue_options ~presets path =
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
            let* parsed = parse_catalogue_options ~presets value in
            Ok (parsed, Some (revision_of raw)))

let load_agent_options path = Result.map (fun (options, revision) -> legacy_options options, revision)
  (load_catalogue_options ~presets:(preset_names ()) path)

let write_catalogue_options ~presets path ~changes ~expected =
  let path = pathlib path in
  let* stored, current = load_catalogue_options ~presets path in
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
          String.compare a b)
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
                      ( kind,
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

let write_agent_options path ~changes ~expected =
  let changes = List.map (fun (preset, tokens) -> Preset.to_string preset, tokens) changes in
  Result.map (fun (options, revision) -> legacy_options options, revision)
    (write_catalogue_options ~presets:(preset_names ()) path ~changes ~expected)

module With_catalogue (Catalogue : sig val presets : string list end) = struct
  let known_presets = List.sort_uniq String.compare Catalogue.presets
  let enabled_agents = enabled_catalogue ~presets:known_presets
  let parse = parse_catalogue ~presets:known_presets
  let defaults = defaults_catalogue ~presets:known_presets
  let doctor = doctor_catalogue ~presets:known_presets
  let load_with_revision = load_catalogue_with_revision ~presets:known_presets
  let load_from_env ~env ~home = Result.map fst (load_with_revision ~env ~home)
  let validate_update = validate_catalogue_update ~presets:known_presets
  let write_update = write_catalogue_update ~presets:known_presets
  let parse_agent_options = parse_catalogue_options ~presets:known_presets
  let load_agent_options = load_catalogue_options ~presets:known_presets
  let write_agent_options path ~changes ~expected =
    let* () = List.fold_left (fun result (name, _) ->
      let* () = result in
      if List.mem name known_presets then Ok () else invalid (Options_unknown_preset name)) (Ok ()) changes in
    let* _ = parse_agent_options (J.Object [ "v", J.Int 1; "options", J.Object (
      List.filter_map (fun (name, tokens) ->
        if tokens = [] then None else Some (name, J.List (List.map (fun token -> J.String token) tokens))) changes) ]) in
    write_catalogue_options ~presets:known_presets path ~changes ~expected
end
