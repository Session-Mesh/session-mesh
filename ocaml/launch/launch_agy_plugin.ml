(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module J = Launch_json

let name = "session-mesh"

let is_executable p =
  match Unix.stat p with
  | { Unix.st_kind = Unix.S_REG; _ } -> (
      match Unix.access p [ Unix.X_OK ] with
      | () -> true
      | exception Unix.Unix_error _ -> false)
  | _ -> false
  | exception Unix.Unix_error _ -> false

let text value = J.encode ~ensure_ascii:true J.Indent2 value ^ "\n"

(* The board, then the tracker when it is installed: Launch_install.servers
   with [bridge] as the board's program. *)
let servers install bridge =
  if bridge = "" || not (is_executable bridge) then []
  else
    let work =
      if is_executable (Launch_install.work install) then
        [
          ( "mesh-work",
            Launch_install.work install,
            [],
            [
              ("WL_AGENT", Launch_agent.Agent.to_string Launch_agent.Agent.Agy);
            ] );
        ]
      else []
    in
    ("mesh-board", bridge, [], [])
    :: ((if Launch_install.notes_enabled install then
           [ ("mesh-notes", bridge, [ "--notes" ], []) ]
         else [])
        @ work)

let stdio_entry (command, args, env) =
  J.Object
    ([ ("command", J.String command); ("args", J.List (List.map (fun arg -> J.String arg) args)) ]
    @
    if env = [] then []
    else [ ("env", J.Object (List.map (fun (k, v) -> (k, J.String v)) env)) ])

let files ?bridge ?event install =
  let bridge = Option.value bridge ~default:(Launch_install.board install) in
  let event =
    Option.value event ~default:(Launch_install.event_helper install)
  in
  let timeout =
    Option.value ~default:J.Null
      (Launch_install.timeout install Launch_agent.Agent.Agy)
  in
  let hook (native, _label) =
    ( native,
      J.List
        [
          J.Object
            [
              ( "command",
                J.String
                  (Printf.sprintf "%s agy %s" (Launch_shlex.quote event) native)
              );
              ("timeout", timeout);
            ];
        ] )
  in
  let plugin =
    J.Object
      [
        ("name", J.String name);
        ("displayName", J.String "Session Mesh");
        ("version", J.String "1.0.0");
        ( "description",
          J.String
            "Board tools and state reports for terminals started by Session \
             Mesh." );
      ]
  in
  let hooks =
    J.Object
      [
        ( name,
          J.Object
            (List.map hook
               (Launch_install.state_hooks install Launch_agent.Agent.Agy)) );
      ]
  in
  let mcp =
    match servers install bridge with
    | [] -> []
    | servers ->
        [
          ( "mcp_config.json",
            text
              (J.Object
                 [
                   ( "mcpServers",
                     J.Object
                       (List.map
                          (fun (n, command, args, env) ->
                            (n, stdio_entry (command, args, env)))
                          servers) );
                 ]) );
        ]
  in
  [ ("plugin.json", text plugin); ("hooks.json", text hooks) ] @ mcp

type write_error = No_bridge of string | Not_empty of string | Io of string

let write_error_message = function
  | No_bridge board ->
      Printf.sprintf
        "no executable %s: the plugin was not written (install the bridge, or \
         set MESH_BIN_DIR to the directory that holds it)"
        board
  | Not_empty target -> target ^ " is not empty"
  | Io message -> message

let rec mkdir_p dir =
  if not (Sys.file_exists dir) then (
    let parent = Filename.dirname dir in
    if parent <> dir then mkdir_p parent;
    try Unix.mkdir dir 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

let write install directory =
  let files = files install in
  if not (List.mem_assoc "mcp_config.json" files) then
    Error (No_bridge (Launch_install.board install))
  else
    match
      mkdir_p directory;
      Sys.readdir directory
    with
    | exception Unix.Unix_error (e, _, arg) ->
        Error (Io (Printf.sprintf "%s: %s" arg (Unix.error_message e)))
    | exception Sys_error message -> Error (Io message)
    | entries when Array.length entries > 0 -> Error (Not_empty directory)
    | _ -> (
        try
          List.iter
            (fun (file, content) ->
              let path = Filename.concat directory file in
              let fd =
                Unix.openfile path
                  [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_TRUNC; Unix.O_CLOEXEC ]
                  0o666
              in
              Fun.protect
                ~finally:(fun () -> Unix.close fd)
                (fun () ->
                  let b = Bytes.unsafe_of_string content in
                  let rec go off =
                    if off < Bytes.length b then
                      go (off + Unix.write fd b off (Bytes.length b - off))
                  in
                  go 0))
            files;
          Ok ()
        with Unix.Unix_error (e, _, arg) ->
          Error (Io (Printf.sprintf "%s: %s" arg (Unix.error_message e))))
