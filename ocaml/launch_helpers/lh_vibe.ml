(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Lh_types
open Lh_common

module Launch_id = struct
  type t = string

  let to_string t = t
end

type launch = { command : Shell_line.t; hooks : Launch_id.t option }
type limits = { disabled : bool; disabled_tools : string list }

let max_bytes = 1 lsl 20
let limits_max = 256
let token_mark = "@@mesh-env:MESH_SESSION_TOKEN@@"
let ( let* ) = Result.bind
let truthy = function Some v when v <> "" -> Some v | Some _ | None -> None

let retired =
  List.map
    (fun t -> (t, "whiteboard"))
    [
      "whiteboard_get";
      "whiteboard_replace";
      "whiteboard_open";
      "whiteboard_refresh";
      "whiteboard_revisions";
      "whiteboard_revision";
      "whiteboard_revision_diff";
      "whiteboard_latest_change";
      "whiteboard_restore";
    ]
  @ List.map
      (fun t -> (t, "demo"))
      [
        "demo_create";
        "demo_update";
        "demo_revisions";
        "demo_open";
        "demo_list";
        "demo_create_named";
        "demo_read_named";
        "demo_update_named";
        "demo_revisions_named";
        "demo_restore_named";
        "demo_open_named";
      ]
  @ List.map
      (fun t -> (t, "mail"))
      [
        "agent_peers";
        "agent_inbox";
        "agent_message_read";
        "agent_message_send";
        "agent_message_reply";
        "agent_message_ack";
      ]
  @ List.map
      (fun t -> (t, "session"))
      [
        "session_create_request";
        "session_restart_request";
        "session_action_status";
        "session_accounts";
        "session_account_switch_request";
      ]

exception Refused of string

let refused path what =
  raise
    (Refused (Printf.sprintf "%s %s: no Vibe session was started" path what))

(* _read_vibe_config: None for no file or one Vibe cannot read either. *)
let read_config (sys : Lh_sys.t) path =
  match sys.open_read path ~max:max_bytes with
  | Error e
    when List.exists
           (fun x -> Lh_os_error.is x e)
           Unix.[ ENOENT; ENOTDIR; EACCES; EPERM ] ->
      None
  | Error e ->
      refused path
        (Printf.sprintf "cannot be opened (%s)" (Lh_os_error.strerror e))
  | Ok (Directory_fd _ | Not_regular) -> refused path "is not a regular file"
  | Ok (Regular { data; _ }) when String.length data > max_bytes ->
      refused path (Printf.sprintf "is larger than %d bytes" max_bytes)
  | Ok (Regular { data; _ }) -> Some data

let limits_in sys path name =
  match read_config sys path with
  | None -> (false, [])
  | Some data -> (
      if not (String.is_valid_utf_8 data) then
        refused path "cannot be read (UnicodeDecodeError)";
      match Launch_toml.loads data with
      | Error Invalid -> (false, [])
      | Error Unsupported -> refused path "cannot be read (RecursionError)"
      | Ok root ->
          let servers =
            match List.assoc_opt "mcp_servers" root with
            | Some (Launch_toml.Array l) -> l
            | _ -> []
          in
          List.fold_left
            (fun (disabled, tools) server ->
              match server with
              | Launch_toml.Table fields
                when List.assoc_opt "name" fields
                     = Some (Launch_toml.String name) ->
                  ( disabled
                    || List.assoc_opt "disabled" fields
                       = Some (Launch_toml.Bool true),
                    tools
                    @
                    match List.assoc_opt "disabled_tools" fields with
                    | Some (Launch_toml.Array names) ->
                        List.filter_map
                          (function
                            | Launch_toml.String s -> Some s | _ -> None)
                          names
                    | Some _ | None -> [] )
              | _ -> (disabled, tools))
            (false, []) servers)

let vibe_home (c : config) =
  match truthy (Env.find c.process_env "VIBE_HOME") with
  | Some configured -> c.sys.expanduser (Launch_fs.pathlib_str configured)
  | None -> Some (path_join (c.sys.home ()) ".vibe")

type limits_error = Vibe_refused of string | Home_unknown

exception Home

let user_limits (c : config) ~cwd name =
  let name_s = Server_name.to_string name in
  try
    let home = match vibe_home c with Some h -> h | None -> raise Home in
    let disabled, tools =
      List.fold_left
        (fun (disabled, tools) path ->
          let off, names = limits_in c.sys path name_s in
          (disabled || off, tools @ names))
        (false, [])
        [ path_join home "config.toml"; path_join cwd ".vibe/config.toml" ]
    in
    let tools = List.sort_uniq compare tools in
    let tools =
      match name with
      | Board ->
          List.sort_uniq compare
            (tools @ List.filter_map (fun t -> List.assoc_opt t retired) tools)
      | Work | Notes -> tools
    in
    if List.length tools > limits_max then
      Error
        (Vibe_refused
           (Printf.sprintf
              "the configuration disables %d tools of %s (at most %d are \
               repeated): no Vibe session was started"
              (List.length tools) name_s limits_max))
    else Ok { disabled; disabled_tools = tools }
  with
  | Refused m -> Error (Vibe_refused m)
  | Home -> Error Home_unknown

let mcp_value (c : config) reach limits =
  match mesh_servers c Vibe ~reach:(Some reach) ~bridge:None with
  | [] -> None
  | servers ->
      let entries =
        List.map
          (fun (s : server) ->
            let env =
              List.fold_left
                (fun acc n -> set n (`String ("@@mesh-env:" ^ n ^ "@@")) acc)
                (List.map (fun (k, v) -> (k, `String v)) s.env)
                s.identity_env
            in
            let base =
              [
                ("name", `String (Server_name.to_string s.name));
                ("transport", `String "stdio");
                ("command", `String s.command);
                ("args", `List (List.map (fun arg -> `String arg) s.args));
                ("env", `Assoc env);
              ]
            in
            let extra =
              match List.assoc_opt s.name limits with
              | None -> []
              | Some l ->
                  (if l.disabled then [ ("disabled", `Bool true) ] else [])
                  @
                  if l.disabled_tools <> [] then
                    [
                      ( "disabled_tools",
                        `List (List.map (fun t -> `String t) l.disabled_tools)
                      );
                    ]
                  else []
            in
            `Assoc (base @ extra))
          servers
      in
      let text = dumps (`List entries) in
      let m = String.length token_mark in
      let rec find i =
        if i + m > String.length text then None
        else if String.sub text i m = token_mark then Some i
        else find (i + 1)
      in
      Option.map
        (fun i ->
          ( String.sub text 0 i,
            String.sub text (i + m) (String.length text - i - m) ))
        (find 0)

let shell_words text =
  let n = String.length text in
  let prefix = "@@mesh-env:" in
  let p = String.length prefix in
  let is_name ch = (ch >= 'A' && ch <= 'Z') || ch = '_' in
  (* The mark at [i]: the name and the index after it. *)
  let mark_at i =
    if i + p > n || String.sub text i p <> prefix then None
    else
      let j = ref (i + p) in
      while !j < n && is_name text.[!j] do
        incr j
      done;
      if !j > i + p && !j + 2 <= n && text.[!j] = '@' && text.[!j + 1] = '@'
      then Some (String.sub text (i + p) (!j - i - p), !j + 2)
      else None
  in
  let b = Buffer.create (n + 16) in
  let rec go start i =
    if i >= n then
      Buffer.add_string b
        (Launch_shlex.quote (String.sub text start (n - start)))
    else
      match mark_at i with
      | Some (name, next) ->
          Buffer.add_string b
            (Launch_shlex.quote (String.sub text start (i - start)));
          Buffer.add_string b ("\"$" ^ name ^ "\"");
          go next next
      | None -> go start (i + 1)
  in
  go 0 0;
  Buffer.contents b

exception Os of Lh_os_error.t

let os = function Ok v -> v | Error e -> raise (Os e)

(* remove_vibe_hooks_dir: iterative, never through a link. *)
let remove_dir (sys : Lh_sys.t) path =
  match sys.lstat path with
  | Error e when Lh_os_error.is Unix.ENOENT e -> ()
  | Error e -> raise (Os e)
  | Ok { kind = Directory; _ } ->
      let rec walk directories = function
        | [] -> directories
        | current :: pending ->
            os (sys.chmod current 0o700);
            let pending =
              List.fold_left
                (fun pending name ->
                  let entry = Filename.concat current name in
                  match sys.lstat entry with
                  | Ok { kind = Directory; _ } -> entry :: pending
                  | Ok _ | Error _ ->
                      os (sys.unlink entry);
                      pending)
                pending
                (os (sys.readdir current))
            in
            walk (current :: directories) pending
      in
      List.iter (fun d -> os (sys.rmdir d)) (walk [] [ path ])
  | Ok _ -> os (sys.unlink path)

let timeout_text (c : config) =
  match Launch_install.timeout c.install Vibe with
  | Some (Launch_json.Int i) -> string_of_int i
  | Some (Launch_json.Float f) -> Launch_json.float_repr f
  | Some _ | None -> "None"

let hooks_dir (c : config) launch_id =
  let sys = c.sys in
  let command = Launch_install.event_helper c.install in
  if not (sys.access_x command) then None
  else
    let timeout = "timeout = " ^ timeout_text c in
    let lines =
      List.concat_map
        (fun (point, label) ->
          [
            "[[hooks]]";
            Printf.sprintf "name = \"session-mesh-%s\""
              (Option.value ~default:"" label);
            Printf.sprintf "type = \"%s\"" point;
            "command = "
            ^ Py_json.dumps (`String (Launch_shlex.quote command ^ " vibe"));
            timeout;
            "";
          ])
        (Launch_install.state_hooks c.install Vibe)
      @ List.concat_map
          (fun (h : Launch_install.hook) ->
            [
              "[[hooks]]";
              "name = \"session-mesh-project-context\"";
              Printf.sprintf "type = \"%s\"" h.event;
              "command = " ^ Py_json.dumps (`String (Launch_shlex.join h.argv));
              timeout;
              "";
            ])
          (Launch_install.project_hooks c.install Vibe)
    in
    let conf_dir = Abs_path.to_string c.conf_dir in
    let root = path_join conf_dir "mesh-vibe-hooks" in
    let directory = path_join root launch_id in
    let vibe = path_join directory ".vibe" in
    let build () =
      os (mkdir_p sys conf_dir 0o700 ~parents:true ~exist_ok:true);
      (match sys.mkdir root 0o700 with
      | Ok () -> ()
      | Error e when Lh_os_error.is Unix.EEXIST e -> ()
      | Error e -> raise (Os e));
      (match os (sys.lstat root) with
      | { kind = Directory; uid; _ } when uid = sys.getuid () -> ()
      | _ -> raise (Os (Lh_os_error.make Unix.ENOTDIR root)));
      os (sys.chmod root 0o700);
      remove_dir sys directory;
      os (sys.mkdir directory 0o700);
      os (sys.mkdir vibe 0o700);
      os
        (sys.write_new
           (path_join vibe "hooks.toml")
           ~perm:0o400 (String.concat "\n" lines));
      os (sys.chmod vibe 0o500);
      os (sys.chmod directory 0o500)
    in
    match build () with
    | () -> Some (Ok directory)
    | exception Os e -> (
        match remove_dir sys directory with
        | () -> Some (Error e)
        | exception Os e' -> Some (Error e'))

let prepare_vibe (c : config) command ~cwd =
  let* argv =
    match Launch_shlex.split command with
    | Ok w -> Ok w
    | Error No_closing_quotation ->
        Error (Lh_error.Crash "ValueError: No closing quotation")
    | Error No_escaped_character ->
        Error (Lh_error.Crash "ValueError: No escaped character")
  in
  match argv with
  | program :: rest when Launch_text.basename program = "vibe" -> (
      let launch_id = "vibe-" ^ c.sys.token_hex 12 in
      let limits =
        List.fold_left
          (fun acc name ->
            let* acc = acc in
            let* l = user_limits c ~cwd name in
            Ok (acc @ [ (name, l) ]))
          (Ok []) Server_name.all
      in
      match limits with
      | Error (Vibe_refused m) ->
          Error
            (Lh_error.Http { status = Conflict; text = "Mistral Vibe: " ^ m })
      | Error Home_unknown ->
          Error
            (Lh_error.Crash "RuntimeError: Could not determine home directory.")
      | Ok limits -> (
          let hooks =
            match hooks_dir c launch_id with
            | None -> Ok None
            | Some (Ok d) -> Ok (Some d)
            | Some (Error e) ->
                Error
                  (Lh_error.Http
                     {
                       status = Service_unavailable;
                       text =
                         Printf.sprintf
                           "Mistral Vibe: the hooks directory could not be \
                            prepared (%s): no Vibe session was started"
                           (Lh_os_error.class_name e);
                     })
          in
          let* hooks = hooks in
          let words =
            program
            :: (match hooks with Some d -> [ "--add-dir"; d ] | None -> [])
            @ rest
          in
          let id = Option.map (fun _ -> launch_id) hooks in
          match mcp_value c (mesh_reach_env c) limits with
          | None ->
              Ok
                {
                  command =
                    Shell_line.unsafe_of_string (Launch_shlex.join words);
                  hooks = id;
                }
          | Some (before, after) ->
              let script =
                Printf.sprintf
                  "export VIBE_MCP_SERVERS=%s\"$MESH_SESSION_TOKEN\"%s; exec \
                   \"$@\""
                  (Launch_shlex.quote before)
                  (shell_words after)
              in
              Ok
                {
                  command =
                    Shell_line.unsafe_of_string
                      (Printf.sprintf "/bin/sh -c %s sh %s"
                         (Launch_shlex.quote script)
                         (Launch_shlex.join words));
                  hooks = id;
                }))
  | _ ->
      Error
        (Lh_error.Http
           { status = Bad_request; text = "Non-canonical Vibe command" })
