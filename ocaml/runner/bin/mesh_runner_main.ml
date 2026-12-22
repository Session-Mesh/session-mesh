(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type mode = Console | Read | Write | Mcp | Logout | Transcripts | Rename | Attach | History | Open | Profile | Wake | Platform | Board_mcp | Ptyhost | Sessions | Web | Demo_maintain

let commands =
  [ ("mesh-runner-console", Console);
    ("work-read", Read);
    ("work-write", Write);
    ("work-mcp", Mcp);
    ("mesh-logout-all", Logout);
    ("mesh-read", Transcripts);
    ("mesh-rename", Rename);
    ("mesh-attach", Attach);
    ("mesh-history", History);
    ("mesh-open", Open);
    ("mesh-profile", Profile);
    ("mesh-claude-wake", Wake);
    ("mesh-platform", Platform);
    ("mesh-board-mcp", Board_mcp);
    ("mesh-ptyhost", Ptyhost);
    ("mesh-sessions", Sessions);
    ("mesh-web", Web);
    ("mesh-demo-maintain", Demo_maintain) ]

let mode_of_command name = List.assoc_opt name commands

let mode_of_name name =
  List.find_map
    (fun (command, mode) ->
      let source_name =
        String.map (fun c -> if c = '-' then '_' else c) command ^ "_main.exe"
      in
      if name = source_name
         || List.exists (fun suffix -> name = command ^ suffix)
              [ ""; "-linux-x86_64"; "-linux-aarch64"; "-macos-arm64" ]
      then Some mode else None)
    commands

let run_transcripts () =
  match Mesh_read.Config.from_env () with
  | Error message ->
      prerr_endline ("mesh-read: " ^ message);
      78
  | Ok config ->
      Mcp_kit_stdio.run_channels (Mesh_read.server config) stdin stdout;
      0

let run_mcp () =
  Work_mcp.Work_identity.scrub_environment ();
  let server = Work_mcp.Work_server.server () in
  let server =
    match Mesh_environment.read Mesh_environment.trace_journal with
    | Some path when path <> "" && not (Filename.is_relative path) ->
        Mcp_kit.Server.with_observer server (Mesh_trace_journal.observer_anonymous ())
    | _ -> server
  in
  Work_mcp.Work_stdio.run server stdin stdout;
  0

exception Write_failed of string * string

(* A line that cannot be written (a closed or broken pipe, a full disk) stops
   the command at once: exit 1, never an uncaught exception. *)
let line name channel text =
  try
    output_string channel text;
    output_char channel '\n';
    flush channel
  with Sys_error message -> raise (Write_failed (name, message))

(* Said on stderr when it is stdout that failed; stderr may be gone too. *)
let report_failed_write name message =
  if name = "stdout" then
    try
      prerr_endline
        (Printf.sprintf "mesh-logout-all: cannot write on %s (%s)" name message)
    with Sys_error _ -> ()

let run_logout args =
  (* A mesh that closes the connection while the request is written is a mesh
     that does not answer (EPIPE), not a reason to die. *)
  Sys.set_signal Sys.sigpipe Sys.Signal_ignore;
  let output =
    { Mesh_logout_all.out = line "stdout" stdout; err = line "stderr" stderr }
  in
  match Mesh_logout_all.run ~getenv:Mesh_environment.logout_source ~args output with
  | code -> code
  | exception Write_failed (name, message) ->
      report_failed_write name message;
      (* Not [exit]: its flush of the line left in the channel would fail
         again, uncaught. *)
      Unix._exit 1

let main name args =
  (* A known alias keeps its parser; explicit selection is for renamed images. *)
  let selected =
    match mode_of_name name with
    | Some mode -> Some (mode, args)
    | None -> (
        match args with
        | command :: rest -> Option.map (fun mode -> (mode, rest)) (mode_of_command command)
        | [] -> None)
  in
  match selected with
  | Some (Console, _) -> Runner_console.run (); 0
  | Some (Read, args) -> Work_read.Wr_cmd.main args
  | Some (Write, args) -> Work_write.Ww_cmd.main args
  | Some (Mcp, _) -> run_mcp ()
  | Some (Logout, args) -> run_logout args
  | Some (Transcripts, _) -> run_transcripts ()
  | Some (Rename, args) -> Mesh_session_cli.Rename_native.run args
  | Some (Attach, args) -> Mesh_session_cli.Attach_native.run args
  | Some (History, args) ->
      Mesh_runner_commands.History_native.run args;
      0
  | Some (Open, args) ->
      Mesh_runner_commands.Open_native.run args;
      0
  | Some (Profile, args) ->
      Mesh_runner_commands.Profile_native.run args;
      0
  | Some (Wake, args) ->
      Mesh_runner_commands.Wake_native.run args;
      0
  | Some (Platform, args) ->
      Mesh_runner_commands.Platform_native.run args;
      0
  | Some (Board_mcp, args) ->
      Mesh_runner_commands.Board_mcp_native.run args;
      0
  | Some (Ptyhost, args) ->
      Mesh_runner_commands.Ptyhost_native.run args;
      0
  | Some (Sessions, args) ->
      Mesh_runner_commands.Sessions_native.run args;
      0
  | Some (Web, args) ->
      Mesh_runner_commands.Web_native.run args;
      0
  | Some (Demo_maintain, args) ->
      Mesh_runner_commands.Demo_maintain_native.run args;
      0
  | None ->
      prerr_endline ("usage: renamed runner requires a command: " ^ String.concat ", " (List.map fst commands));
      2

let () = exit (main (Filename.basename Sys.argv.(0)) (List.tl (Array.to_list Sys.argv)))
