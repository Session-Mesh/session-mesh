(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Lh_types
open Lh_common

type major = Not_found | Unreadable | V1 | V2 | Unsupported
type notice = Opencode_unsupported | Opencode_unreadable

let notice_to_string = function
  | Opencode_unsupported -> "opencode-unsupported"
  | Opencode_unreadable -> "opencode-unreadable"

type key = string * int * int * int * float * float
type cache = (key, string) Hashtbl.t

let cache () = Hashtbl.create 4
let ( let* ) = Result.bind
let conflict text = Error (Lh_error.Http { status = Conflict; text })
let truthy = function Some v when v <> "" -> Some v | Some _ | None -> None

let unsupported_resume =
  "This OpenCode version is not supported by session-mesh (only 1.x and 2.x \
   are): a conversation cannot be resumed"

let unreadable_resume =
  "The OpenCode version could not be read (opencode not found, or no version \
   answer): a conversation cannot be resumed"

let unknown_session =
  "OpenCode 2 would start an empty conversation: the conversation is not in \
   OpenCode's store, resume refused"

let executable (c : config) env =
  let home =
    match truthy (Env.find env "HOME") with
    | Some h -> h
    | None -> c.sys.home ()
  in
  let search =
    String.concat ":"
      [
        path_join home ".local/bin";
        path_join home ".opencode/bin";
        Option.value ~default:"/usr/bin:/bin" (Env.find env "PATH");
      ]
  in
  which c.sys "opencode" ~path:search

let is_space ch =
  ch = ' ' || (ch >= '\t' && ch <= '\r') || (ch >= '\x1c' && ch <= '\x1f')

let is_digit ch = ch >= '0' && ch <= '9'

(* _OPENCODE_VERSION.fullmatch: [opencode\s+]v?\d+.\d+.\d+[0-9A-Za-z.+-]*,
   group 1 from the first digit. *)
let version_of text =
  let n = String.length text in
  let digits i =
    let j = ref i in
    while !j < n && is_digit text.[!j] do
      incr j
    done;
    if !j = i then None else Some !j
  in
  let tail_ok i =
    let ok = ref true in
    for k = i to n - 1 do
      let ch = text.[k] in
      if
        not
          (is_digit ch
          || (ch >= 'a' && ch <= 'z')
          || (ch >= 'A' && ch <= 'Z')
          || ch = '.' || ch = '+' || ch = '-')
      then ok := false
    done;
    !ok
  in
  let from i =
    let i = if i < n && text.[i] = 'v' then i + 1 else i in
    let dot j = if j < n && text.[j] = '.' then Some (j + 1) else None in
    match
      Option.bind
        (Option.bind (Option.bind (Option.bind (digits i) dot) digits) dot)
        digits
    with
    | Some j when tail_ok j -> Some (String.sub text i (n - i))
    | Some _ | None -> None
  in
  let prefixed =
    if n > 8 && String.sub text 0 8 = "opencode" && is_space text.[8] then (
      let j = ref 8 in
      while !j < n && is_space text.[!j] do
        incr j
      done;
      (* \s+ backtracks, but the next character is v or a digit: no space. *)
      from !j)
    else None
  in
  match prefixed with Some v -> Some v | None -> from 0

let version (c : config) (cache : cache) exe env =
  let sys = c.sys in
  let real = sys.realpath exe in
  match sys.stat real with
  | Error _ -> None
  | Ok s -> (
      let key = (real, s.dev, s.ino, s.size, s.mtime, s.ctime) in
      match Hashtbl.find_opt cache key with
      | Some v -> Some v
      | None -> (
          let probe =
            [
              ( "PATH",
                Option.value ~default:"/usr/bin:/bin" (Env.find env "PATH") );
              ( "HOME",
                match Env.find env "HOME" with
                | Some h -> h
                | None -> sys.home () );
              ("OPENCODE_DISABLE_AUTOUPDATE", "1");
            ]
          in
          match
            sys.run ~argv:[ exe; "--version" ] ~env:probe ~cwd:"/" ~timeout:5.
          with
          | Error (Run_failed | Undecodable) -> None
          | Ok out -> (
              match version_of (Launch_text.strip out) with
              | None -> None
              | Some v ->
                  Hashtbl.replace cache key v;
                  Some v)))

let major_of v =
  let first =
    match String.index_opt v '.' with Some i -> String.sub v 0 i | None -> v
  in
  let rec strip s =
    if String.length s > 1 && s.[0] = '0' then
      strip (String.sub s 1 (String.length s - 1))
    else s
  in
  match strip first with "1" -> V1 | "2" -> V2 | _ -> Unsupported

let resolved c cache env =
  match executable c env with
  | None -> (None, Not_found)
  | Some exe -> (
      match version c cache exe env with
      | None -> (Some exe, Unreadable)
      | Some v -> (Some exe, major_of v))

type profile = { id : string; context_revision : string }

type request = {
  command : string;
  cwd : string;
  env : Env.t;
  fresh : bool;
  require_v2 : bool;
  profile : profile option;
  require_lock : bool;
  helper : string option;
}

let default_request (c : config) ~command =
  {
    command;
    cwd = "/";
    env = c.process_env;
    fresh = false;
    require_v2 = false;
    profile = None;
    require_lock = false;
    helper = None;
  }

let resumed_id words =
  let rec go session = function
    | [] -> Ok session
    | word :: rest -> (
        let name, sep, value = Launch_text.partition word '=' in
        match name with
        | "--session" | "-s" -> (
            if session <> None then
              conflict "Multiple OpenCode session selectors"
            else if sep then go (Some value) rest
            else
              match rest with
              | v :: rest -> go (Some v) rest
              | [] -> go (Some "") [])
        | ("--prompt" | "--log-level") when not sep ->
            go session (match rest with _ :: r -> r | [] -> [])
        | _ -> go session rest)
  in
  match words with [] -> Ok None | _ :: rest -> go None rest

let file_uri path =
  let b = Buffer.create (String.length path + 7) in
  Buffer.add_string b "file://";
  String.iter
    (fun ch ->
      match ch with
      | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | '-' | '~' | '/' ->
          Buffer.add_char b ch
      | _ -> Buffer.add_string b (Printf.sprintf "%%%02X" (Char.code ch)))
    path;
  Buffer.contents b

let quote_plus s =
  let b = Buffer.create (String.length s) in
  String.iter
    (fun ch ->
      match ch with
      | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | '-' | '~' ->
          Buffer.add_char b ch
      | ' ' -> Buffer.add_char b '+'
      | _ -> Buffer.add_string b (Printf.sprintf "%%%02X" (Char.code ch)))
    s;
  Buffer.contents b

let servers (c : config) reach ~disabled =
  List.filter_map
    (fun (s : server) ->
      if List.mem s.name disabled then None
      else
        Some
          ( Server_name.to_string s.name,
            `Assoc
              ([
                 ("type", `String "local");
                 ("command", `List (List.map (fun arg -> `String arg) (s.command :: s.args)));
               ]
              @
              if s.env = [] then []
              else
                [
                  ( "environment",
                    `Assoc (List.map (fun (k, v) -> (k, `String v)) s.env) );
                ]) ))
    (mesh_servers c Opencode ~reach:(Some reach) ~bridge:None)

let config_v1 (c : config) reach =
  let plugin =
    Abs_path.to_string Abs_path.(c.source_dir / "opencode-mesh-plugin.ts")
  in
  let mcp =
    match servers c reach ~disabled:[] with
    | [] -> []
    | s -> [ ("mcp", `Assoc s) ]
  in
  let plugin =
    if is_file c.sys plugin then
      [ ("plugin", `List [ `String (file_uri plugin) ]) ]
    else []
  in
  dumps (`Assoc (mcp @ plugin))

let config_v2 (c : config) reach ~disabled =
  let plugin =
    Abs_path.to_string Abs_path.(c.source_dir / "opencode-mesh-plugin-v2")
  in
  let mcp =
    match servers c reach ~disabled with
    | [] -> []
    | s -> [ ("mcp", `Assoc [ ("servers", `Assoc s) ]) ]
  in
  let plugins =
    if is_file c.sys (path_join plugin "index.ts") then
      [ ("plugins", `List [ `Assoc [ ("package", `String plugin) ] ]) ]
    else []
  in
  dumps (`Assoc (mcp @ plugins))

let starts_with p s =
  String.length s >= String.length p && String.sub s 0 (String.length p) = p

let user_disabled_servers (c : config) ~cwd env =
  match executable c env with
  | None -> None
  | Some exe -> (
      let probe =
        [
          ("PATH", Option.value ~default:"/usr/bin:/bin" (Env.find env "PATH"));
          ( "HOME",
            match Env.find env "HOME" with Some h -> h | None -> c.sys.home ()
          );
          ("OPENCODE_DISABLE_AUTOUPDATE", "1");
        ]
        @ List.filter
            (fun (name, _) ->
              (starts_with "XDG_" name || starts_with "OPENCODE_" name)
              && name <> "OPENCODE_DISABLE_AUTOUPDATE")
            (Env.to_list env)
      in
      let target = "/api/config?location%5Bdirectory%5D=" ^ quote_plus cwd in
      match
        c.sys.run
          ~argv:[ exe; "api"; "get"; target; "--standalone" ]
          ~env:probe ~cwd ~timeout:15.
      with
      | Error (Run_failed | Undecodable) -> None
      | Ok out -> (
          match dict (Yojson.Safe.from_string out) with
          | exception Yojson.Json_error _ -> None
          | `List sources ->
              let field k = function
                | `Assoc f -> List.assoc_opt k f
                | _ -> None
              in
              Some
                (List.filter
                   (fun name ->
                     List.exists
                       (fun source ->
                         match
                           Option.bind
                             (Option.bind
                                (Option.bind (field "info" source) (field "mcp"))
                                (field "servers"))
                             (field (Server_name.to_string name))
                         with
                         | Some (`Assoc entry) ->
                             List.assoc_opt "disabled" entry = Some (`Bool true)
                         | Some _ | None -> false)
                       sources)
                   Server_name.all)
          | _ -> None))

let route_address (c : config) =
  let socket = Abs_path.to_string c.pty_socket in
  let directory =
    match String.rindex_opt socket '/' with
    | Some 0 | None -> "/"
    | Some i -> String.sub socket 0 i
  in
  match c.sys.lstat directory with
  | Error _ -> conflict "Private OpenCode route socket is unavailable"
  | Ok info ->
      let path = path_join directory ("oc-" ^ c.sys.token_hex 8 ^ ".sock") in
      if
        String.length path >= 108
        || info.kind <> Directory
        || info.uid <> c.sys.geteuid ()
        || info.perm land 0o077 <> 0
      then conflict "Private OpenCode route socket is unavailable"
      else Ok path

let is_profile_lock = function
  | `Assoc [ ("profile_lock", (`Bool true | `Int 1)) ] -> true
  | `Assoc [ ("profile_lock", `Float f) ] -> f = 1.
  | _ -> false

let v2_command (c : config) words ~cwd env ~fresh ~launcher ~route =
  let* words =
    match Launch_resume.opencode2_command ~fresh words with
    | Ok args -> Ok (Launch_resume.Arg.render args)
    | Error e -> conflict (Launch_resume.opencode2_message e)
  in
  let* resumed = resumed_id words in
  let* () =
    match resumed with
    | Some id when not (c.sys.opencode_session_exists id (Env.to_list env)) ->
        conflict unknown_session
    | Some _ | None -> Ok ()
  in
  let disabled =
    match user_disabled_servers c ~cwd env with
    | None -> Server_name.all
    | Some l -> l
  in
  let config = config_v2 c (mesh_reach_env c) ~disabled in
  let environment =
    ("OPENCODE_CONFIG_CONTENT=" ^ Launch_shlex.quote config)
    ::
    (match route with
    | Some r -> [ "MESH_OPENCODE_ROUTE_SOCKET=" ^ Launch_shlex.quote r ]
    | None -> [])
  in
  Ok
    (String.concat " "
       (("env" :: environment) @ [ Launch_shlex.join (launcher @ words) ]))

let opencode_command (c : config) cache (r : request) =
  let exe, major = resolved c cache r.env in
  let* () =
    if r.require_v2 && (exe = None || major <> V2) then
      conflict
        "Selected OpenCode profile requires a readable OpenCode 2 executable"
    else Ok ()
  in
  let* words =
    match Launch_shlex.split r.command with
    | Ok w -> Ok w
    | Error No_closing_quotation ->
        Error (Lh_error.Crash "ValueError: No closing quotation")
    | Error No_escaped_character ->
        Error (Lh_error.Crash "ValueError: No escaped character")
  in
  let words =
    match (exe, words) with
    | Some e, "opencode" :: rest -> e :: rest
    | _ -> words
  in
  let line s = Shell_line.unsafe_of_string s in
  match major with
  | V1 ->
      let config = config_v1 c (mesh_reach_env c) in
      Ok
        ( line
            ("env OPENCODE_CONFIG_CONTENT=" ^ Launch_shlex.quote config ^ " "
           ^ Launch_shlex.join words),
          None )
  | V2 ->
      let exe = Option.get exe in
      let* launcher, route =
        match r.profile with
        | None -> Ok ([], None)
        | Some p ->
            let* () =
              match words with
              | w :: _ when c.sys.realpath w = c.sys.realpath exe -> Ok ()
              | _ ->
                  conflict "Selected OpenCode profile launcher is unavailable"
            in
            let capability =
              Option.bind r.helper (fun helper ->
                  c.sys.accounts_capability ~helper)
            in
            if Option.fold ~none:false ~some:is_profile_lock capability then
              let helper = Option.get r.helper in
              let launcher =
                [
                  helper;
                  "accounts";
                  "exec-opencode-profile";
                  Abs_path.to_string Abs_path.(c.conf_dir / "accounts.json");
                  p.id;
                  p.context_revision;
                ]
              in
              if c.linux then
                let* route = route_address c in
                Ok (launcher, Some route)
              else Ok (launcher, None)
            else if r.require_lock || c.linux then
              conflict "OpenCode profile locking is unavailable"
            else Ok ([], None)
      in
      let* text =
        v2_command c words ~cwd:r.cwd r.env ~fresh:r.fresh ~launcher ~route
      in
      Ok (line text, None)
  | Not_found | Unreadable | Unsupported ->
      let unreadable =
        match major with
        | Not_found | Unreadable -> true
        | V1 | V2 | Unsupported -> false
      in
      if
        List.exists
          (fun w ->
            let name, _, _ = Launch_text.partition w '=' in
            List.mem name [ "--session"; "-s"; "--continue"; "-c"; "--fork" ])
          words
      then
        conflict (if unreadable then unreadable_resume else unsupported_resume)
      else
        Ok
          ( line ("env -u MESH_SESSION_TOKEN " ^ Launch_shlex.join words),
            Some
              (if unreadable then Opencode_unreadable else Opencode_unsupported)
          )
