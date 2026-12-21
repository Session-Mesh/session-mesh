(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh-history: the History index helper, driven over stdin/stdout by
   the web server. The database path is MESH_HISTORY_DB, else history.sqlite in
   MESH_CACHE_DIR, else ~/.cache/session-mesh. See Mesh_history_protocol. *)

let cache_dir () =
  match Mesh_environment.read Mesh_environment.cache_dir with
  | Some d when d <> "" -> d
  | _ -> (
      match Mesh_environment.read Mesh_environment.home with
      | Some h when h <> "" ->
          Filename.concat (Filename.concat h ".cache") "session-mesh"
      | _ ->
          prerr_endline "mesh-history: HOME is not set";
          exit 78)

let database_path () =
  match Mesh_environment.read Mesh_environment.history_db with
  | Some p when p <> "" -> p
  | _ -> Filename.concat (cache_dir ()) "history.sqlite"

let rec mkdir_private dir =
  if not (Sys.file_exists dir) then begin
    mkdir_private (Filename.dirname dir);
    try Unix.mkdir dir 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  end

let open_store path () =
  (try mkdir_private (Filename.dirname path) with Unix.Unix_error _ -> ());
  Mesh_history_store.open_ ~path ()

let serve_history () =
  (* The index holds prompts and replies: private to the user, WAL files too. *)
  ignore (Unix.umask 0o077);
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  let protocol =
    Mesh_history_protocol.create ~open_store:(open_store (database_path ()))
  in
  Mesh_history_protocol.serve protocol stdin stdout

let registry_path () =
  let dir =
    match Mesh_environment.read Mesh_environment.conf_dir with
    | Some d when d <> "" ->
        if Filename.is_relative d then invalid_arg "MESH_CONF_DIR must be absolute";
        d
    | _ ->
        let home = match Mesh_environment.read Mesh_environment.home with
          | Some d when d <> "" -> d
          | _ -> (Unix.getpwuid (Unix.getuid ())).pw_dir
        in
        Filename.concat home ".config/session-mesh"
  in
  Filename.concat dir "conversation-names.json"

let read_registry_frame () =
  (* Leave room for the legacy 16 MiB rename payload and its JSON envelope. *)
  let max_bytes = 32 * 1024 * 1024 in
  let frame = Buffer.create 4096 in
  let chunk = Bytes.create 4096 in
  let rec read remaining =
    let count = In_channel.input stdin chunk 0 (min remaining (Bytes.length chunk)) in
    if count = remaining then invalid_arg "conversation-name frame too large";
    if count > 0 then (
      Buffer.add_subbytes frame chunk 0 count;
      read (remaining - count))
  in
  read (max_bytes + 1);
  let frame = Buffer.contents frame in
  let length = String.length frame in
  if length = 0 || String.index_opt frame '\n' <> Some (length - 1) then
    invalid_arg "expected one newline-terminated frame";
  String.sub frame 0 (length - 1)

let serve_registry () =
  try
    let request = read_registry_frame () in
    let response = Conversation_protocol.handle ~path:(registry_path ()) request in
    print_endline response
  with
  | Invalid_argument _ ->
      prerr_endline "mesh-history: invalid conversation-name invocation or frame";
      exit 64
  | Mesh_conversation_store.Parent_exited -> exit 75

let board_path () =
  let dir =
    match Mesh_environment.read Mesh_environment.conf_dir with
    | Some d when d <> "" -> d
    | _ ->
        let home = match Mesh_environment.read Mesh_environment.home with
          | Some d when d <> "" -> d
          | _ -> (Unix.getpwuid (Unix.getuid ())).pw_dir
        in
        Filename.concat home ".config/session-mesh"
  in
  match Board_ids.Store_path.of_string (Filename.concat dir "board.json") with
  | Some path -> path
  | None -> invalid_arg "MESH_CONF_DIR must be absolute"

let serve_board () =
  (* The whiteboards are private to the user, lock file included. *)
  ignore (Unix.umask 0o077);
  try
    let request = read_registry_frame () in
    match Board_protocol.handle_file ~path:(board_path ()) request with
    | Ok response -> print_endline response
    | Error Board_protocol.Malformed_frame -> raise (Invalid_argument "board frame")
  with
  | Invalid_argument _ ->
      prerr_endline "mesh-history: invalid board-store invocation or frame";
      exit 64
  | Mesh_conversation_store.Parent_exited -> exit 75

let run args =
  match args with
  | [ "--board-store" ] -> serve_board ()
  | [ "--conversation-names" ] -> serve_registry ()
  | [ "--flow-read" ] -> Mesh_flow_cli.run "read"
  | [ "--flow-write" ] -> Mesh_flow_cli.run "write"
  | _ -> serve_history ()
